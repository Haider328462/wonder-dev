//! Multi-account Git/GitHub switcher for Wonder Dev.
//!
//! Stores named accounts (Git name/email + optional GitHub username) and can
//! switch the active account for a workspace:
//!   * writes `user.name`/`user.email` to the local repo and/or global git config
//!   * runs `gh auth switch --hostname github.com --user <githubUsername>` so
//!     pushes and `gh pr` commands follow the selected GitHub login
//!   * optionally writes a repo-local credential helper that authenticates with
//!     `gh auth token -u <githubUsername>` (the token stays in gh's keyring)
//!
//! Wonder Dev does not store GitHub tokens itself: `gh` keeps them in the OS
//! secret store and this crate only asks `gh` which accounts exist.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const CONFIG_FILE_NAME: &str = "accounts.json";
const APP_NAME: &str = "wonder-dev";
/// GitHub host used for every `gh` call.
const GH_HOST: &str = "github.com";
/// Git config key holding credential helpers for github.com (used repo-locally).
const CREDENTIAL_HELPER_KEY: &str = "credential.https://github.com.helper";

fn default_true() -> bool {
    true
}

/// Override for the `gh` executable (tests / custom installs).
fn gh_program() -> String {
    std::env::var("WONDER_DEV_GH")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "gh".to_string())
}

/// A named Git/GitHub account.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub name: String,
    pub git_name: String,
    pub git_email: String,
    pub github_username: Option<String>,
    /// Whether this account is the default for new workspaces.
    pub is_default: bool,
    pub created_at: u64,
}

/// Result of listing accounts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    pub id: String,
    pub name: String,
    pub git_name: String,
    pub git_email: String,
    pub github_username: Option<String>,
    pub is_default: bool,
    pub created_at: u64,
}

/// Parameters for creating an account.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAccountParams {
    pub name: String,
    pub git_name: String,
    pub git_email: String,
    pub github_username: Option<String>,
    pub is_default: bool,
}

/// Parameters for switching to an account.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAccountParams {
    pub account_id: String,
    /// Write `user.name`/`user.email` to the local repo config (`.git/config`).
    pub apply_git_local: bool,
    /// Write `user.name`/`user.email` to the global git config (`~/.gitconfig`).
    pub apply_git_global: bool,
    /// Run `gh auth switch` so pushes and `gh pr` follow the GitHub account.
    #[serde(default = "default_true")]
    pub apply_github_login: bool,
    /// Write a repo-local credential helper that pushes as the account even when
    /// another gh login is active.
    #[serde(default)]
    pub apply_repo_credentials: bool,
    /// Workspace root used to locate the repo.
    pub workspace_root: Option<String>,
}

/// Result of a switch operation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAccountResult {
    pub account_id: String,
    pub name: String,
    pub git_written_local: bool,
    pub git_written_global: bool,
    pub repo_credentials_written: bool,
    pub github_login_switched: bool,
    /// Active `gh` account after the switch, when `gh` is available.
    pub github_active_account: Option<String>,
    /// GitHub username that is configured on the account but not signed in to `gh`.
    pub github_needs_signin: Option<String>,
    pub warnings: Vec<String>,
}

/// Snapshot of the identity configuration for a workspace: what commits are made
/// as, which gh account is active, and which account this repo pushes as.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoAccountStatus {
    pub workspace_root: String,
    pub commit_name: Option<String>,
    pub commit_email: Option<String>,
    pub gh_available: bool,
    pub gh_active_account: Option<String>,
    pub gh_signed_in_accounts: Vec<String>,
    /// Account this repo pushes as from repo-local settings (per-project helper or
    /// a username embedded in the origin URL); `None` when the repo inherits gh.
    pub repo_push_account: Option<String>,
    /// Effective push account: `repo_push_account` when set, else the active gh account.
    pub push_account: Option<String>,
    /// GitHub username of the stored account whose email matches the commit email.
    pub expected_account: Option<String>,
    /// True when commits are made as one GitHub account but pushes authenticate as another.
    pub mismatch: bool,
    pub warnings: Vec<String>,
}

/// Error type for account operations.
#[derive(Debug)]
pub enum AccountError {
    Io(String),
    Serialization(String),
    Git(String),
    NotFound(String),
    Invalid(String),
}

impl std::fmt::Display for AccountError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AccountError::Io(s) => write!(f, "io error: {s}"),
            AccountError::Serialization(s) => write!(f, "serialization error: {s}"),
            AccountError::Git(s) => write!(f, "git error: {s}"),
            AccountError::NotFound(s) => write!(f, "account not found: {s}"),
            AccountError::Invalid(s) => write!(f, "invalid input: {s}"),
        }
    }
}

impl std::error::Error for AccountError {}

/// Signed-in `gh` accounts and the active one, from `gh auth status`.
struct GhStatus {
    available: bool,
    error: Option<String>,
    active: Option<String>,
    signed_in: Vec<String>,
}

/// Manages persistence and switching of Git/GitHub accounts.
pub struct AccountManager {
    config_path: PathBuf,
    accounts: BTreeMap<String, Account>,
    next_id: u64,
}

impl AccountManager {
    /// Open (or create) the account store at the OS config dir.
    pub fn open() -> Result<Self, AccountError> {
        let config_dir = dirs::config_dir()
            .ok_or_else(|| AccountError::Io("could not determine config directory".to_string()))?
            .join(APP_NAME);
        fs::create_dir_all(&config_dir)
            .map_err(|e| AccountError::Io(format!("creating config dir: {e}")))?;
        let config_path = config_dir.join(CONFIG_FILE_NAME);

        let accounts = if config_path.exists() {
            let text = fs::read_to_string(&config_path)
                .map_err(|e| AccountError::Io(format!("reading accounts: {e}")))?;
            let raw: BTreeMap<String, Account> = serde_json::from_str(&text)
                .map_err(|e| AccountError::Serialization(format!("parsing accounts: {e}")))?;
            raw
        } else {
            BTreeMap::new()
        };

        let next_id = accounts
            .values()
            .filter_map(|a| a.id.strip_prefix("acc-").and_then(|s| s.parse::<u64>().ok()))
            .max()
            .map(|m| m + 1)
            .unwrap_or(1);

        Ok(Self {
            config_path,
            accounts,
            next_id,
        })
    }

    fn save(&self) -> Result<(), AccountError> {
        let text = serde_json::to_string_pretty(&self.accounts)
            .map_err(|e| AccountError::Serialization(format!("serializing accounts: {e}")))?;
        if let Some(parent) = self.config_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| AccountError::Io(format!("creating config dir: {e}")))?;
        }
        fs::write(&self.config_path, text)
            .map_err(|e| AccountError::Io(format!("writing accounts: {e}")))?;
        Ok(())
    }

    /// List all accounts.
    pub fn list(&self) -> Vec<AccountSummary> {
        self.accounts
            .values()
            .map(|a| AccountSummary {
                id: a.id.clone(),
                name: a.name.clone(),
                git_name: a.git_name.clone(),
                git_email: a.git_email.clone(),
                github_username: a.github_username.clone(),
                is_default: a.is_default,
                created_at: a.created_at,
            })
            .collect()
    }

    /// Get the current default account (first account marked default, else the
    /// first account overall).
    pub fn current(&self) -> Option<AccountSummary> {
        self.accounts
            .values()
            .find(|a| a.is_default)
            .or_else(|| self.accounts.values().next())
            .map(|a| AccountSummary {
                id: a.id.clone(),
                name: a.name.clone(),
                git_name: a.git_name.clone(),
                git_email: a.git_email.clone(),
                github_username: a.github_username.clone(),
                is_default: a.is_default,
                created_at: a.created_at,
            })
    }

    /// Create a new account.
    pub fn create(&mut self, params: CreateAccountParams) -> Result<AccountSummary, AccountError> {
        if params.git_name.trim().is_empty() || params.git_email.trim().is_empty() {
            return Err(AccountError::Invalid(
                "git name and email are required".to_string(),
            ));
        }

        let id = format!("acc-{}", self.next_id);
        self.next_id += 1;

        let account = Account {
            id: id.clone(),
            name: params.name,
            git_name: params.git_name,
            git_email: params.git_email,
            github_username: params.github_username,
            is_default: params.is_default,
            created_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
        };

        // Only one default at a time.
        if account.is_default {
            for a in self.accounts.values_mut() {
                a.is_default = false;
            }
        }

        self.accounts.insert(id.clone(), account.clone());
        self.save()?;

        Ok(AccountSummary {
            id,
            name: account.name,
            git_name: account.git_name,
            git_email: account.git_email,
            github_username: account.github_username,
            is_default: account.is_default,
            created_at: account.created_at,
        })
    }

    /// Delete an account.
    pub fn delete(&mut self, account_id: &str) -> Result<(), AccountError> {
        if self.accounts.remove(account_id).is_none() {
            return Err(AccountError::NotFound(account_id.to_string()));
        }
        self.save()?;
        Ok(())
    }

    /// Set the default account.
    pub fn set_default(&mut self, account_id: &str) -> Result<(), AccountError> {
        if self.accounts.get(account_id).is_none() {
            return Err(AccountError::NotFound(account_id.to_string()));
        }
        for a in self.accounts.values_mut() {
            a.is_default = false;
        }
        if let Some(a) = self.accounts.get_mut(account_id) {
            a.is_default = true;
        }
        self.save()?;
        Ok(())
    }

    /// Switch to an account: apply git config, change the active `gh` login and
    /// optionally write per-project push credentials.
    pub fn switch(
        &self,
        params: &SwitchAccountParams,
    ) -> Result<SwitchAccountResult, AccountError> {
        let account = self
            .accounts
            .get(&params.account_id)
            .ok_or_else(|| AccountError::NotFound(params.account_id.clone()))?;

        let mut warnings = Vec::new();
        let mut git_written_local = false;
        let mut git_written_global = false;
        let mut repo_credentials_written = false;
        let mut github_login_switched = false;
        let mut github_active_account: Option<String> = None;
        let mut github_needs_signin: Option<String> = None;

        let root = params.workspace_root.as_deref().unwrap_or(".");

        if params.apply_git_local || params.apply_git_global {
            if params.apply_git_local {
                // Local repo config: run git inside the workspace root so it targets .git/config.
                if !is_git_repo(root) {
                    warnings.push(
                        "no .git found in workspace root; local git config not written".to_string(),
                    );
                } else {
                    Self::git_config(root, &["user.name", &account.git_name], true)?;
                    Self::git_config(root, &["user.email", &account.git_email], true)?;
                    git_written_local = true;
                }
            }

            if params.apply_git_global {
                Self::git_global_config(&["user.name", &account.git_name])?;
                Self::git_global_config(&["user.email", &account.git_email])?;
                git_written_global = true;
            }
        }

        // Step 1 (core fix): make the active gh login follow the switch.
        if params.apply_github_login {
            let username = account
                .github_username
                .as_deref()
                .map(str::trim)
                .filter(|u| !u.is_empty());
            match username {
                None => warnings.push(
                    "account has no GitHub username; gh login was not changed".to_string(),
                ),
                Some(username) => {
                    let status = Self::gh_status();
                    github_active_account = status.active.clone();
                    if !status.available {
                        warnings.push(format!(
                            "gh CLI is not available ({}); gh login was not changed",
                            status.error.unwrap_or_default()
                        ));
                    } else if !status.signed_in.iter().any(|u| u == username) {
                        github_needs_signin = Some(username.to_string());
                        warnings.push(format!(
                            "Not signed in to gh as {username}, run `gh auth login`"
                        ));
                    } else {
                        let was_active = status.active.as_deref() == Some(username);
                        match Self::gh_auth_switch(username) {
                            Ok(()) => {
                                github_login_switched = !was_active;
                                github_active_account = Some(username.to_string());
                            }
                            Err(e) => {
                                warnings.push(format!(
                                    "could not switch gh active account to {username}: {e}"
                                ));
                            }
                        }
                    }
                }
            }
        }

        // Step 3: remember the account in this repo's own git settings.
        if params.apply_repo_credentials {
            match account
                .github_username
                .as_deref()
                .map(str::trim)
                .filter(|u| !u.is_empty())
            {
                None => warnings.push(
                    "account has no GitHub username; per-project credentials not written"
                        .to_string(),
                ),
                Some(username) => {
                    if !is_valid_github_username(username) {
                        warnings.push(format!(
                            "'{username}' is not a valid GitHub username; per-project credentials not written"
                        ));
                    } else if !is_git_repo(root) {
                        warnings.push(
                            "no .git found in workspace root; per-project credentials not written"
                                .to_string(),
                        );
                    } else {
                        match Self::write_repo_credentials(root, username) {
                            Ok(()) => repo_credentials_written = true,
                            Err(e) => warnings.push(format!(
                                "could not write per-project credentials: {e}"
                            )),
                        }
                    }
                }
            }
        }

        Ok(SwitchAccountResult {
            account_id: params.account_id.clone(),
            name: account.name.clone(),
            git_written_local,
            git_written_global,
            repo_credentials_written,
            github_login_switched,
            github_active_account,
            github_needs_signin,
            warnings,
        })
    }

    /// Inspect a workspace: git commit identity, active `gh` account and the
    /// account this repo pushes as.
    pub fn inspect(&self, workspace_root: &str) -> RepoAccountStatus {
        let mut warnings = Vec::new();
        let gh = Self::gh_status();
        if !gh.available {
            warnings.push(format!(
                "gh CLI is not available ({})",
                gh.error.clone().unwrap_or_default()
            ));
        }

        let is_repo = is_git_repo(workspace_root);
        let commit_name = if is_repo {
            git_value(workspace_root, &["config", "--get", "user.name"])
        } else {
            None
        };
        let commit_email = if is_repo {
            git_value(workspace_root, &["config", "--get", "user.email"])
        } else {
            None
        };

        let repo_push_account = if is_repo {
            repo_push_account(workspace_root)
        } else {
            None
        };
        let push_account = repo_push_account.clone().or_else(|| gh.active.clone());

        let expected_account = commit_email.as_deref().and_then(|email| {
            self.accounts
                .values()
                .find(|a| a.git_email.trim().eq_ignore_ascii_case(email.trim()))
                .and_then(|a| a.github_username.clone())
        });

        let mismatch = match (&expected_account, &push_account) {
            (Some(expected), Some(push)) => !expected.eq_ignore_ascii_case(push),
            _ => false,
        };
        if mismatch {
            if let (Some(expected), Some(push)) = (&expected_account, &push_account) {
                warnings.push(format!("Commits as {expected}, but pushes as {push}"));
            }
        }

        RepoAccountStatus {
            workspace_root: workspace_root.to_string(),
            commit_name,
            commit_email,
            gh_available: gh.available,
            gh_active_account: gh.active,
            gh_signed_in_accounts: gh.signed_in,
            repo_push_account,
            push_account,
            expected_account,
            mismatch,
            warnings,
        }
    }

    // --- gh helpers ---

    /// Query `gh auth status --hostname github.com`.
    fn gh_status() -> GhStatus {
        let output = Command::new(gh_program())
            .args(["auth", "status", "--hostname", GH_HOST])
            .stdin(Stdio::null())
            .output();
        match output {
            Err(e) => GhStatus {
                available: false,
                error: Some(format!("could not run gh: {e}")),
                active: None,
                signed_in: Vec::new(),
            },
            Ok(out) => {
                let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
                text.push('\n');
                text.push_str(&String::from_utf8_lossy(&out.stderr));
                let (active, signed_in) = parse_gh_auth_status(&text);
                GhStatus {
                    available: true,
                    error: None,
                    active,
                    signed_in,
                }
            }
        }
    }

    /// Run `gh auth switch --hostname github.com --user <username>`.
    fn gh_auth_switch(username: &str) -> Result<(), String> {
        let output = Command::new(gh_program())
            .args(["auth", "switch", "--hostname", GH_HOST, "--user", username])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("could not run gh: {e}"))?;
        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            Err(if stderr.is_empty() { stdout } else { stderr })
        }
    }

    // --- git helpers ---

    fn git_config(repo_root: &str, args: &[&str], local: bool) -> Result<(), AccountError> {
        let mut cmd = Command::new("git");
        cmd.args(["-C", repo_root, "config"]);
        if local {
            cmd.arg("--local");
        } else {
            cmd.arg("--global");
        }
        cmd.args(args);
        let output = cmd
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .stdin(Stdio::null())
            .output()
            .map_err(|e| AccountError::Git(format!("spawning git config: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(AccountError::Git(format!(
                "git config {:?} failed: {}",
                args,
                stderr.trim()
            )));
        }
        Ok(())
    }

    fn git_global_config(args: &[&str]) -> Result<(), AccountError> {
        let output = Command::new("git")
            .args(["config", "--global"])
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .stdin(Stdio::null())
            .output()
            .map_err(|e| AccountError::Git(format!("spawning git config --global: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(AccountError::Git(format!(
                "git config --global {:?} failed: {}",
                args,
                stderr.trim()
            )));
        }
        Ok(())
    }

    /// Write a repo-local credential helper that authenticates with `username`
    /// via `gh auth token -u <username>`. The token stays in gh's keyring.
    fn write_repo_credentials(root: &str, username: &str) -> Result<(), AccountError> {
        // Drop any earlier repo-local helper list so repeated switches stay clean.
        let _ = Command::new("git")
            .args(["-C", root, "config", "--local", "--unset-all", CREDENTIAL_HELPER_KEY])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        // Empty value resets helpers inherited from system/global config.
        Self::git_config(root, &[CREDENTIAL_HELPER_KEY, ""], true)?;
        let helper = format!(
            "!f() {{ echo username={username}; echo \"password=$(gh auth token -u {username})\"; }}; f"
        );
        Self::git_config(root, &["--add", CREDENTIAL_HELPER_KEY, &helper], true)?;
        Ok(())
    }
}

/// Parse `gh auth status` output: returns `(active_account, signed_in_accounts)`.
fn parse_gh_auth_status(text: &str) -> (Option<String>, Vec<String>) {
    let mut active = None;
    let mut signed_in: Vec<String> = Vec::new();
    let mut current: Option<String> = None;
    for raw in text.lines() {
        let line = raw.trim();
        let account = line
            .split_once("Logged in to ")
            .and_then(|(_, rest)| {
                rest.split_once(" account ")
                    .or_else(|| rest.split_once(" as "))
            })
            .map(|(_, rest)| rest.split_whitespace().next().unwrap_or(""))
            .map(|name| {
                name.trim_matches(|c: char| {
                    !(c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
                })
            })
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        if let Some(user) = account {
            if !signed_in.iter().any(|u| u == &user) {
                signed_in.push(user.clone());
            }
            current = Some(user);
            continue;
        }
        if let Some((_, value)) = line.split_once("Active account:") {
            if value.trim().eq_ignore_ascii_case("true") {
                active = current.clone();
            }
        }
    }
    (active, signed_in)
}

/// Extract the username from a credential helper value like
/// `!f() { echo username=alice; echo ...; }; f`.
fn extract_helper_username(helper: &str) -> Option<String> {
    let (_, rest) = helper.split_once("username=")?;
    let user: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .collect();
    if user.is_empty() {
        None
    } else {
        Some(user)
    }
}

/// GitHub usernames: 1-39 characters, ASCII letters, digits and hyphens, and
/// cannot start or end with a hyphen. Used to keep generated credential helpers
/// safe to embed in a shell function.
fn is_valid_github_username(username: &str) -> bool {
    !username.is_empty()
        && username.len() <= 39
        && !username.starts_with('-')
        && !username.ends_with('-')
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn is_git_repo(root: &str) -> bool {
    Path::new(root).join(".git").exists()
}

/// Run `git -C <root> <args>` and return trimmed stdout when successful.
fn git_value(root: &str, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .args(["-C", root])
        .args(args)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Account this repo pushes as based on repo-local settings: the per-project
/// credential helper written by Switch, or a username embedded in an https origin.
fn repo_push_account(root: &str) -> Option<String> {
    if let Some(values) = git_value(
        root,
        &["config", "--local", "--get-all", CREDENTIAL_HELPER_KEY],
    ) {
        for line in values.lines() {
            if let Some(user) = extract_helper_username(line) {
                return Some(user);
            }
        }
    }
    if let Some(url) = git_value(root, &["remote", "get-url", "origin"]) {
        if let Some(rest) = url.trim().strip_prefix("https://") {
            if let Some((userinfo, _)) = rest.split_once('@') {
                if !userinfo.contains('/') {
                    let user = userinfo.split(':').next().unwrap_or("").trim();
                    if !user.is_empty() && !user.eq_ignore_ascii_case("git") {
                        return Some(user.to_string());
                    }
                }
            }
        }
    }
    None
}

impl Default for AccountManager {
    fn default() -> Self {
        Self::open().unwrap_or_else(|_| Self {
            config_path: PathBuf::new(),
            accounts: BTreeMap::new(),
            next_id: 1,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(id: &str, name: &str, email: &str, github: Option<&str>) -> Account {
        Account {
            id: id.to_string(),
            name: name.to_string(),
            git_name: name.to_string(),
            git_email: email.to_string(),
            github_username: github.map(str::to_string),
            is_default: false,
            created_at: 0,
        }
    }

    fn manager(accounts: Vec<Account>, dir: &Path) -> AccountManager {
        AccountManager {
            config_path: dir.join("accounts.json"),
            accounts: accounts.into_iter().map(|a| (a.id.clone(), a)).collect(),
            next_id: 10,
        }
    }

    #[test]
    fn parses_gh_auth_status_with_active_account() {
        let text = "\
github.com
  ✓ Logged in to github.com account Haider328462 (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

  ✓ Logged in to github.com account conversionmarketingpros (keyring)
  - Active account: false
  - Git operations protocol: https
";
        let (active, signed_in) = parse_gh_auth_status(text);
        assert_eq!(active.as_deref(), Some("Haider328462"));
        assert_eq!(signed_in, vec!["Haider328462", "conversionmarketingpros"]);
    }

    #[test]
    fn parses_gh_auth_status_with_failed_login() {
        let text = "\
github.com
  X Failed to log in to github.com account olduser (keyring)
  - The token in keyring is invalid.
  ✓ Logged in to github.com account work (keyring)
  - Active account: true
";
        let (active, signed_in) = parse_gh_auth_status(text);
        assert_eq!(active.as_deref(), Some("work"));
        assert_eq!(signed_in, vec!["work"]);
    }

    #[test]
    fn parses_gh_auth_status_when_logged_out() {
        let (active, signed_in) = parse_gh_auth_status(
            "You are not logged into any GitHub hosts. Run gh auth login to authenticate.\n",
        );
        assert!(active.is_none());
        assert!(signed_in.is_empty());
    }

    #[test]
    fn extracts_username_from_credential_helper() {
        let helper = "!f() { echo username=conversionmarketingpros; echo \"password=$(gh auth token -u conversionmarketingpros)\"; }; f";
        assert_eq!(
            extract_helper_username(helper).as_deref(),
            Some("conversionmarketingpros")
        );
        assert_eq!(extract_helper_username("!/usr/bin/gh auth git-credential"), None);
    }

    #[test]
    fn validates_github_usernames() {
        assert!(is_valid_github_username("conversionmarketingpros"));
        assert!(is_valid_github_username("Haider328462"));
        assert!(!is_valid_github_username(""));
        assert!(!is_valid_github_username("-bad"));
        assert!(!is_valid_github_username("-bad; rm -rf ~"));
        assert!(!is_valid_github_username("has space"));
    }

    /// End-to-end switch with a fake `gh` on PATH. Covers: unknown gh account ->
    /// warning + needs-signin; signed-in account -> `gh auth switch` runs and the
    /// active account changes; per-project credentials are written repo-locally;
    /// `inspect` reports the mismatch against the commit email.
    #[test]
    fn switch_drives_gh_login_and_repo_credentials() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let git = |args: &[&str]| {
            let status = Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap();
            assert!(status.success(), "git {:?} failed", args);
        };
        git(&["init", "--quiet"]);
        git(&["remote", "add", "origin", "https://github.com/Haider328462/wonder-dev.git"]);

        // Fake gh: keeps the active account in a state file.
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let state = dir.path().join("gh-active");
        fs::write(&state, "Haider328462").unwrap();
        let fake_gh = bin.join("gh");
        let script = format!(
            r#"#!/usr/bin/env bash
set -u
STATE="{state}"
case "$1 $2" in
  "auth status")
    active="$(cat "$STATE" 2>/dev/null || true)"
    echo "github.com"
    for user in conversionmarketingpros Haider328462; do
      if [ "$user" = "$active" ]; then flag=true; else flag=false; fi
      echo "  Logged in to github.com account $user (keyring)"
      echo "  - Active account: $flag"
    done
    ;;
  "auth switch")
    user=""
    shift 2
    while [ $# -gt 0 ]; do
      case "$1" in
        --user) user="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    echo "$user" > "$STATE"
    ;;
  "auth token")
    echo "fake-token"
    ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
"#,
            state = state.display()
        );
        fs::write(&fake_gh, script).unwrap();
        fs::set_permissions(&fake_gh, fs::Permissions::from_mode(0o755)).unwrap();

        let mgr = manager(
            vec![
                account(
                    "acc-1",
                    "conversionmarketingpros",
                    "integrations@conversionmarketingpros.com",
                    Some("conversionmarketingpros"),
                ),
                account(
                    "acc-2",
                    "Personal",
                    "haiderbrobhi@gmail.com",
                    Some("Haider328462"),
                ),
            ],
            dir.path(),
        );

        // Only this test changes the gh override; restore it afterwards.
        let previous = std::env::var("WONDER_DEV_GH").ok();
        std::env::set_var("WONDER_DEV_GH", &fake_gh);
        let result = mgr.switch(&SwitchAccountParams {
            account_id: "acc-1".to_string(),
            apply_git_local: true,
            apply_git_global: false,
            apply_github_login: true,
            apply_repo_credentials: true,
            workspace_root: Some(repo.to_string_lossy().into_owned()),
        });
        let status_after_switch = mgr.inspect(&repo.to_string_lossy());

        // An account whose GitHub username is not signed in to gh: no failure,
        // just a warning and a needs-signin flag.
        let mgr2 = manager(
            vec![account("acc-3", "ghost", "ghost@example.com", Some("ghost-user"))],
            dir.path(),
        );
        let ghost = mgr2.switch(&SwitchAccountParams {
            account_id: "acc-3".to_string(),
            apply_git_local: false,
            apply_git_global: false,
            apply_github_login: true,
            apply_repo_credentials: false,
            workspace_root: Some(repo.to_string_lossy().into_owned()),
        });

        match previous {
            Some(value) => std::env::set_var("WONDER_DEV_GH", value),
            None => std::env::remove_var("WONDER_DEV_GH"),
        }

        let result = result.unwrap();
        assert!(result.git_written_local);
        assert!(!result.git_written_global);
        assert!(result.github_login_switched);
        assert_eq!(result.github_active_account.as_deref(), Some("conversionmarketingpros"));
        assert_eq!(result.github_needs_signin, None);
        assert!(result.repo_credentials_written);
        assert!(result.warnings.is_empty(), "warnings: {:?}", result.warnings);
        assert_eq!(fs::read_to_string(&state).unwrap().trim(), "conversionmarketingpros");

        // Commit identity in the repo is the account's.
        assert_eq!(
            git_value(&repo.to_string_lossy(), &["config", "--local", "user.email"]).as_deref(),
            Some("integrations@conversionmarketingpros.com")
        );

        // Per-project credential helper is stored repo-locally only.
        let helpers = git_value(
            &repo.to_string_lossy(),
            &["config", "--local", "--get-all", CREDENTIAL_HELPER_KEY],
        )
        .unwrap();
        assert!(helpers.contains("username=conversionmarketingpros"), "helpers: {helpers}");
        assert!(helpers.contains("gh auth token -u conversionmarketingpros"));

        // inspect() sees: commits as conversionmarketingpros, pushes via repo helper.
        assert_eq!(
            status_after_switch.commit_name.as_deref(),
            Some("conversionmarketingpros")
        );
        assert_eq!(
            status_after_switch.expected_account.as_deref(),
            Some("conversionmarketingpros")
        );
        assert_eq!(
            status_after_switch.repo_push_account.as_deref(),
            Some("conversionmarketingpros")
        );
        assert_eq!(
            status_after_switch.push_account.as_deref(),
            Some("conversionmarketingpros")
        );
        assert_eq!(
            status_after_switch.gh_active_account.as_deref(),
            Some("conversionmarketingpros")
        );
        assert!(!status_after_switch.mismatch);

        // Unknown account: not signed in -> no failure, warning + needs-signin.
        let ghost = ghost.unwrap();
        assert!(!ghost.github_login_switched);
        assert_eq!(ghost.github_needs_signin.as_deref(), Some("ghost-user"));
        assert!(ghost
            .warnings
            .iter()
            .any(|w| w.contains("Not signed in to gh as ghost-user")));
    }
}
