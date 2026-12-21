//! Git-aware change intelligence for Wonder Dev.
//!
//! This crate provides read-only Git operations that connect repository
//! state to Wonder Dev's existing code intelligence layers. It shells
//! out to the system `git` binary using safe process argument handling
//! (no shell interpolation), avoiding the heavy `git2`/libgit2 build
//! dependency while remaining free of shell-injection risks.
//!
//! All operations are read-only: no commits, pushes, fetches, checkouts,
//! resets, or history rewrites are ever performed.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Result of a Git availability check.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAvailability {
    pub available: bool,
    pub reason: Option<String>,
    pub version: Option<String>,
}

/// Type of change to a file.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeType {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChange,
    Unmerged,
    Unknown,
}

impl std::fmt::Display for ChangeType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ChangeType::Added => write!(f, "added"),
            ChangeType::Modified => write!(f, "modified"),
            ChangeType::Deleted => write!(f, "deleted"),
            ChangeType::Renamed => write!(f, "renamed"),
            ChangeType::Copied => write!(f, "copied"),
            ChangeType::TypeChange => write!(f, "type-change"),
            ChangeType::Unmerged => write!(f, "unmerged"),
            ChangeType::Unknown => write!(f, "unknown"),
        }
    }
}

/// A single file change detected by Git.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
    pub path: String,
    pub old_path: Option<String>,
    pub change_type: ChangeType,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
    pub ignored: bool,
}

/// Summary of working-tree status for one repository.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub repo_root: String,
    pub workspace_rel: String,
    pub branch: Option<String>,
    pub detached_head: bool,
    pub head_commit: Option<String>,
    pub dirty: bool,
    pub changes: Vec<GitChange>,
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub untracked_count: usize,
    pub conflicted_count: usize,
}

/// Metadata for a single commit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub id: String,
    pub short_id: String,
    pub subject: String,
    pub message: String,
    pub author_name: String,
    pub author_email: String,
    pub committer_name: String,
    pub committer_email: String,
    pub timestamp: u64,
    pub parents: Vec<String>,
    pub file_count: usize,
}

/// Diff between two commits.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCompare {
    pub base: String,
    pub target: String,
    pub changes: Vec<GitChange>,
    pub truncated: bool,
}

/// History entry: a commit plus the files it changed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub commit: GitCommit,
    pub files: Vec<GitChange>,
}

/// Parameters for repository discovery.
#[derive(Debug, Clone)]
pub struct DiscoverOptions {
    pub max_depth: usize,
}

/// Parameters for status queries.
#[derive(Debug, Clone)]
pub struct StatusOptions {
    pub include_untracked: bool,
    pub include_ignored: bool,
    pub limit: usize,
}

/// Parameters for history queries.
#[derive(Debug, Clone)]
pub struct HistoryOptions {
    pub limit: usize,
    pub max_files_per_commit: usize,
    pub path_filter: Option<String>,
}

/// Parameters for commit comparison.
#[derive(Debug, Clone)]
pub struct CompareOptions {
    pub limit: usize,
}

/// Error type for Git operations.
#[derive(Debug)]
pub enum GitError {
    NotAvailable(String),
    NotARepository(String),
    CommandFailed(String),
    ParseError(String),
    InvalidPath(String),
}

impl std::fmt::Display for GitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GitError::NotAvailable(s) => write!(f, "git binary not available: {s}"),
            GitError::NotARepository(s) => write!(f, "not a Git repository: {s}"),
            GitError::CommandFailed(s) => write!(f, "git command failed: {s}"),
            GitError::ParseError(s) => write!(f, "failed to parse git output: {s}"),
            GitError::InvalidPath(s) => write!(f, "path invalid: {s}"),
        }
    }
}

impl std::error::Error for GitError {}

/// A Git repository handle.
#[derive(Debug)]
pub struct GitRepo {
    root: PathBuf,
}

impl GitRepo {
    /// Discover the Git repository that contains `path`, searching upward
    /// up to `max_depth` directory levels.
    pub fn discover(path: &Path, options: &DiscoverOptions) -> Option<GitRepo> {
        if !Self::git_available() {
            return None;
        }
        let mut current = path.to_path_buf();
        let mut depth = 0;
        loop {
            if Self::is_repo_root(&current) {
                return Some(GitRepo {
                    root: current.clone(),
                });
            }
            if depth >= options.max_depth {
                return None;
            }
            match current.parent() {
                Some(parent) if parent != current => {
                    current = parent.to_path_buf();
                    depth += 1;
                }
                _ => return None,
            }
        }
    }

    /// Open a repository at a known root path.
    pub fn open(root: &Path) -> Result<GitRepo, GitError> {
        if !Self::git_available() {
            return Err(GitError::NotAvailable(
                "git binary not found or not executable".to_string(),
            ));
        }
        if !Self::is_repo_root(root) {
            return Err(GitError::NotARepository(
                root.display().to_string(),
            ));
        }
        Ok(GitRepo {
            root: root.to_path_buf(),
        })
    }

    fn git_available() -> bool {
        Command::new("git")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    fn is_repo_root(path: &Path) -> bool {
        path.join(".git").exists()
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Get the working-tree status for this repository.
    pub fn status(&self, options: &StatusOptions) -> Result<GitStatus, GitError> {
        let output = self.run_git(&["status", "--porcelain=v1", "--branch", "--renames"])?;
        let text = String::from_utf8_lossy(&output.stdout);
        self.parse_status(&text, options)
    }

    /// Get recent commit history.
    pub fn history(&self, options: &HistoryOptions) -> Result<Vec<HistoryEntry>, GitError> {
        let limit_arg = format!("-{}", options.limit);
        let mut args = vec![
            "log",
            "--format=%H%x00%s%x00%an%x00%ae%x00%cn%x00%ce%x00%ct%x00%P",
            &limit_arg,
        ];
        if let Some(path_filter) = &options.path_filter {
            args.push("--");
            args.push(path_filter);
        }
        let output = self.run_git(&args)?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut entries = Vec::new();
        for line in text.lines() {
            if line.is_empty() {
                continue;
            }
            let parts: Vec<&str> = line.split('\0').collect();
            if parts.len() < 8 {
                continue;
            }
            let id = parts[0].to_string();
            let subject = parts[1].to_string();
            let author_name = parts[2].to_string();
            let author_email = parts[3].to_string();
            let committer_name = parts[4].to_string();
            let committer_email = parts[5].to_string();
            let timestamp: u64 = parts[6].parse().unwrap_or(0);
            let parents: Vec<String> = parts[7].split_whitespace().map(|s| s.to_string()).collect();

            let short_id = if id.len() >= 7 { id[..7].to_string() } else { id.clone() };

            let message = subject.clone();

            let files = self.commit_files(&id, options.max_files_per_commit)?;

            entries.push(HistoryEntry {
                commit: GitCommit {
                    id,
                    short_id,
                    subject,
                    message,
                    author_name,
                    author_email,
                    committer_name,
                    committer_email,
                    timestamp,
                    parents,
                    file_count: files.len(),
                },
                files,
            });
        }
        Ok(entries)
    }

    /// Compare two commits.
    pub fn compare(&self, base: &str, target: &str, options: &CompareOptions) -> Result<GitCompare, GitError> {
        let output = self.run_git(&["diff", "--name-status", base, target])?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut changes = Vec::new();
        for line in text.lines() {
            if changes.len() >= options.limit {
                break;
            }
            if let Some(change) = self.parse_diff_line(line) {
                changes.push(change);
            }
        }
        let truncated = changes.len() >= options.limit;
        Ok(GitCompare {
            base: base.to_string(),
            target: target.to_string(),
            changes,
            truncated,
        })
    }

    /// Get the current branch name, or `None` for detached HEAD.
    pub fn branch(&self) -> Result<Option<String>, GitError> {
        let output = self.run_git(&["symbolic-ref", "--quiet", "HEAD"])?;
        if !output.stdout.is_empty() {
            let ref_text = String::from_utf8_lossy(&output.stdout);
            let trimmed = ref_text.trim();
            if trimmed.starts_with("refs/heads/") {
                return Ok(Some(trimmed["refs/heads/".len()..].to_string()));
            }
            return Ok(Some(trimmed.to_string()));
        }
        // Detached HEAD.
        let output = self.run_git(&["rev-parse", "HEAD"])?;
        if !output.stdout.is_empty() {
            let _sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
            return Ok(None);
        }
        Ok(None)
    }

    /// Get the HEAD commit SHA (abbreviated).
    pub fn head_commit(&self) -> Result<Option<String>, GitError> {
        let output = self.run_git(&["rev-parse", "--short", "HEAD"])?;
        if output.stdout.is_empty() {
            return Ok(None);
        }
        Ok(Some(String::from_utf8_lossy(&output.stdout).trim().to_string()))
    }

    /// Check whether the working tree is dirty.
    pub fn is_dirty(&self) -> Result<bool, GitError> {
        let output = self.run_git(&["status", "--porcelain=v1"])?;
        Ok(!output.stdout.is_empty())
    }

    fn run_git(&self, args: &[&str]) -> Result<std::process::Output, GitError> {
        let output = Command::new("git")
            .args(args)
            .current_dir(&self.root)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(Stdio::null())
            .output()
            .map_err(|e| GitError::CommandFailed(format!("spawning git: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(GitError::CommandFailed(format!(
                "git {:?} exited with {}: {}",
                args,
                output.status.code().unwrap_or(-1),
                stderr.trim()
            )));
        }
        Ok(output)
    }

    fn parse_status(&self, text: &str, options: &StatusOptions) -> Result<GitStatus, GitError> {
        let mut lines = text.lines();
        let branch_line = lines.next().unwrap_or("");
        let (branch, detached_head) = self.parse_branch_line(branch_line);

        let mut changes = Vec::new();
        let mut staged_count = 0;
        let mut unstaged_count = 0;
        let mut untracked_count = 0;
        let mut conflicted_count = 0;

        for line in lines {
            if line.is_empty() {
                continue;
            }
            if line.len() < 3 {
                continue;
            }
            let x = line.chars().next().unwrap_or(' ');
            let y = line.chars().nth(1).unwrap_or(' ');
            let rest = &line[3..];

            let staged = x != ' ' && x != '?';
            let unstaged = y != ' ' && y != '?';
            let untracked = x == '?' && y == '?';
            let conflicted = x == 'u' || y == 'u' || x == 'a' || y == 'a' || x == 'd' || y == 'd';

            let change_type = self.classify_change(x, y);
            let (path, old_path) = if change_type == ChangeType::Renamed {
                if let Some(arrow_idx) = rest.find(" -> ") {
                    (rest[arrow_idx + 4..].to_string(), Some(rest[..arrow_idx].to_string()))
                } else {
                    (rest.to_string(), None)
                }
            } else {
                let p = if rest.starts_with('"') {
                    unquote_git_path(rest)
                } else {
                    rest.to_string()
                };
                (p, None)
            };

            if untracked && !options.include_untracked {
                continue;
            }

            if conflicted { conflicted_count += 1; }
            if staged { staged_count += 1; }
            if unstaged { unstaged_count += 1; }
            if untracked { untracked_count += 1; }

            changes.push(GitChange {
                path,
                old_path,
                change_type,
                staged,
                unstaged,
                untracked,
                conflicted,
                ignored: false,
            });

            if changes.len() >= options.limit {
                break;
            }
        }

        let head_commit = self.head_commit().ok().flatten();

        Ok(GitStatus {
            repo_root: self.root.display().to_string(),
            workspace_rel: String::new(),
            branch,
            detached_head,
            head_commit,
            dirty: !changes.is_empty(),
            changes,
            staged_count,
            unstaged_count,
            untracked_count,
            conflicted_count,
        })
    }

    fn parse_branch_line(&self, line: &str) -> (Option<String>, bool) {
        let trimmed = line.trim();
        if trimmed.starts_with("## HEAD (no branch)") {
            return (None, true);
        }
        if trimmed.starts_with("## ") {
            let rest = &trimmed[3..];
            let branch = rest.split("...").next().unwrap_or(rest).trim();
            if branch.is_empty() {
                return (None, true);
            }
            return (Some(branch.to_string()), false);
        }
        (None, false)
    }

    fn classify_change(&self, x: char, y: char) -> ChangeType {
        match (x, y) {
            ('A', _) | (' ', 'A') => ChangeType::Added,
            ('M', _) | (' ', 'M') => ChangeType::Modified,
            ('D', _) | (' ', 'D') => ChangeType::Deleted,
            ('R', _) | (' ', 'R') => ChangeType::Renamed,
            ('C', _) | (' ', 'C') => ChangeType::Copied,
            ('T', _) | (' ', 'T') => ChangeType::TypeChange,
            ('U', _) | (' ', 'U') => ChangeType::Unmerged,
            ('?', '?') => ChangeType::Added,
            _ => ChangeType::Unknown,
        }
    }

    fn commit_files(&self, commit_id: &str, max_files: usize) -> Result<Vec<GitChange>, GitError> {
        // Use diff-tree which works for both root and non-root commits.
        let output = self.run_git(&[
            "diff-tree",
            "--no-commit-id",
            "--name-status",
            "-r",
            commit_id,
        ])?;
        let text = String::from_utf8_lossy(&output.stdout);
        Ok(self.parse_diff_lines(&text, max_files))
    }

    fn parse_diff_lines(&self, text: &str, max_files: usize) -> Vec<GitChange> {
        let mut changes = Vec::new();
        for line in text.lines() {
            if changes.len() >= max_files {
                break;
            }
            if let Some(change) = self.parse_diff_line(line) {
                changes.push(change);
            }
        }
        changes
    }

    fn parse_diff_line(&self, line: &str) -> Option<GitChange> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        let parts: Vec<&str> = trimmed.split('\t').collect();
        if parts.is_empty() {
            return None;
        }
        let xy = parts[0];
        if xy.is_empty() {
            return None;
        }
        let x = xy.chars().next().unwrap_or(' ');
        let y = if xy.len() > 1 { xy.chars().nth(1).unwrap_or(' ') } else { ' ' };

        if parts.len() >= 3 {
            return Some(GitChange {
                path: parts[2].to_string(),
                old_path: Some(parts[1].to_string()),
                change_type: self.classify_change(x, y),
                staged: false,
                unstaged: false,
                untracked: false,
                conflicted: false,
                ignored: false,
            });
        }

        if parts.len() >= 2 {
            return Some(GitChange {
                path: parts[1].to_string(),
                old_path: None,
                change_type: self.classify_change(x, y),
                staged: false,
                unstaged: false,
                untracked: false,
                conflicted: false,
                ignored: false,
            });
        }

        None
    }

    pub fn rev_parse_short(&self, commit: &str) -> Result<String, GitError> {
        let output = self.run_git(&["rev-parse", "--short", commit])?;
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }
}

/// Unquote a Git-quoted path string (C-style quoting).
fn unquote_git_path(s: &str) -> String {
    if !s.starts_with('"') {
        return s.to_string();
    }
    let s = &s[1..];
    let mut result = String::new();
    let mut chars = s.chars();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            break;
        }
        if ch == '\\' {
            match chars.next() {
                Some('n') => result.push('\n'),
                Some('t') => result.push('\t'),
                Some('"') => result.push('"'),
                Some('\\') => result.push('\\'),
                Some(c) => result.push(c),
                None => break,
            }
        } else {
            result.push(ch);
        }
    }
    result
}

/// Compute the workspace-relative path of a repo root from a workspace root.
pub fn repo_workspace_rel(workspace_root: &Path, repo_root: &Path) -> String {
    if let Ok(rel) = repo_root.strip_prefix(workspace_root) {
        rel.to_string_lossy().to_string()
    } else {
        repo_root.display().to_string()
    }
}

/// Default options.
impl Default for DiscoverOptions {
    fn default() -> Self {
        Self { max_depth: 10 }
    }
}

impl Default for StatusOptions {
    fn default() -> Self {
        Self {
            include_untracked: true,
            include_ignored: false,
            limit: 500,
        }
    }
}

impl Default for HistoryOptions {
    fn default() -> Self {
        Self {
            limit: 50,
            max_files_per_commit: 20,
            path_filter: None,
        }
    }
}

impl Default for CompareOptions {
    fn default() -> Self {
        Self { limit: 500 }
    }
}

/// Git availability probe: checks whether `git` is installed and returns
/// version info without requiring a repository.
pub fn probe_availability() -> GitAvailability {
    if !GitRepo::git_available() {
        return GitAvailability {
            available: false,
            reason: Some("git binary not found or not executable".to_string()),
            version: None,
        };
    }
    let output = Command::new("git")
        .arg("--version")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .output();
    match output {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            let version = text.split_whitespace().nth(2).map(|s| s.to_string());
            GitAvailability {
                available: true,
                reason: None,
                version,
            }
        }
        Err(e) => GitAvailability {
            available: false,
            reason: Some(format!("spawning git: {e}")),
            version: None,
        },
    }
}
