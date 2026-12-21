use std::process::Command;
use wonder_git::{GitRepo, DiscoverOptions, StatusOptions, HistoryOptions, CompareOptions};

fn init_git_repo(dir: &std::path::Path) {
    Command::new("git")
        .args(["init"])
        .current_dir(dir)
        .output()
        .expect("failed to init git repo");
    Command::new("git")
        .args(["config", "user.email", "test@test.com"])
        .current_dir(dir)
        .output()
        .expect("failed to set email");
    Command::new("git")
        .args(["config", "user.name", "Test"])
        .current_dir(dir)
        .output()
        .expect("failed to set name");
}

fn commit_file(dir: &std::path::Path, name: &str, content: &str, message: &str) {
    std::fs::write(dir.join(name), content).expect("failed to write file");
    Command::new("git")
        .args(["add", name])
        .current_dir(dir)
        .output()
        .expect("failed to add file");
    Command::new("git")
        .args(["commit", "-m", message])
        .current_dir(dir)
        .output()
        .expect("failed to commit");
}

#[test]
fn test_git_availability() {
    let avail = wonder_git::probe_availability();
    if avail.available {
        assert!(avail.version.is_some());
        assert!(avail.reason.is_none());
    } else {
        // Git not available in this environment - skip
        println!("Git not available, skipping availability test");
    }
}

#[test]
fn test_git_discovery() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());

    let opts = DiscoverOptions::default();
    let repo = GitRepo::discover(dir.path(), &opts);
    assert!(repo.is_some(), "should discover git repo at the temp dir");
    assert_eq!(repo.unwrap().root(), dir.path());
}

#[test]
fn test_git_discovery_none() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    // Don't init git - should not find a repo
    let opts = DiscoverOptions::default();
    let repo = GitRepo::discover(dir.path(), &opts);
    assert!(repo.is_none(), "should not find git repo in non-git dir");
}

#[test]
fn test_git_status_clean() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "content1\n", "initial commit");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = StatusOptions {
        include_untracked: true,
        include_ignored: false,
        limit: 100,
    };
    let status = repo.status(&options).expect("should get status");
    assert!(!status.dirty, "clean repo should not be dirty");
    assert_eq!(status.staged_count, 0);
    assert_eq!(status.unstaged_count, 0);
    assert_eq!(status.untracked_count, 0);
    assert!(status.branch.is_some());
    assert!(!status.detached_head);
    assert!(status.head_commit.is_some());
}

#[test]
fn test_git_status_modified_file() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "content1\n", "initial commit");

    // Modify the file
    std::fs::write(dir.path().join("file1.txt"), "content2\n").expect("failed to modify file");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = StatusOptions {
        include_untracked: true,
        include_ignored: false,
        limit: 100,
    };
    let status = repo.status(&options).expect("should get status");
    assert!(status.dirty, "modified repo should be dirty");
    assert_eq!(status.unstaged_count, 1);
    assert_eq!(status.changes.len(), 1);
    assert_eq!(status.changes[0].path, "file1.txt");
    assert_eq!(status.changes[0].change_type, wonder_git::ChangeType::Modified);
    assert!(!status.changes[0].staged);
    assert!(status.changes[0].unstaged);
}

#[test]
fn test_git_status_added_file() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());

    // Create an untracked file
    std::fs::write(dir.path().join("new.txt"), "new file\n").expect("failed to write file");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = StatusOptions {
        include_untracked: true,
        include_ignored: false,
        limit: 100,
    };
    let status = repo.status(&options).expect("should get status");
    assert!(status.dirty);
    assert_eq!(status.untracked_count, 1);
    assert_eq!(status.changes.len(), 1);
    assert_eq!(status.changes[0].path, "new.txt");
    assert_eq!(status.changes[0].change_type, wonder_git::ChangeType::Added);
    assert!(status.changes[0].untracked);
}

#[test]
fn test_git_status_deleted_file() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "content1\n", "initial commit");

    // Delete the file
    std::fs::remove_file(dir.path().join("file1.txt")).expect("failed to delete file");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = StatusOptions {
        include_untracked: true,
        include_ignored: false,
        limit: 100,
    };
    let status = repo.status(&options).expect("should get status");
    assert!(status.dirty);
    assert_eq!(status.changes.len(), 1);
    assert_eq!(status.changes[0].path, "file1.txt");
    assert_eq!(status.changes[0].change_type, wonder_git::ChangeType::Deleted);
}

#[test]
fn test_git_status_staged() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "content1\n", "initial commit");

    // Stage a change
    std::fs::write(dir.path().join("file1.txt"), "content2\n").expect("failed to modify file");
    Command::new("git")
        .args(["add", "file1.txt"])
        .current_dir(dir.path())
        .output()
        .expect("failed to stage file");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = StatusOptions {
        include_untracked: true,
        include_ignored: false,
        limit: 100,
    };
    let status = repo.status(&options).expect("should get status");
    assert!(status.dirty);
    assert_eq!(status.staged_count, 1);
    assert!(status.changes[0].staged);
}

#[test]
fn test_git_history() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "v1\n", "first commit");
    commit_file(dir.path(), "file2.txt", "v1\n", "second commit");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = HistoryOptions {
        limit: 10,
        max_files_per_commit: 20,
        path_filter: None,
    };
    let entries = repo.history(&options).expect("should get history");
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].commit.subject, "second commit");
    assert_eq!(entries[1].commit.subject, "first commit");
    assert!(entries[0].commit.short_id.len() <= 7);
    assert!(!entries[0].commit.parents.is_empty());
    assert!(entries[1].commit.parents.is_empty()); // root commit
}

#[test]
fn test_git_history_with_path_filter() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "v1\n", "commit file1");
    commit_file(dir.path(), "file2.txt", "v1\n", "commit file2");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = HistoryOptions {
        limit: 10,
        max_files_per_commit: 20,
        path_filter: Some("file1.txt".to_string()),
    };
    let entries = repo.history(&options).expect("should get history");
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].commit.subject, "commit file1");
}

#[test]
fn test_git_compare() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "v1\n", "first commit");
    let first_sha_output = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(dir.path())
        .output()
        .expect("failed to get sha");
    let first_sha = String::from_utf8(first_sha_output.stdout)
        .unwrap()
        .trim()
        .to_string();

    commit_file(dir.path(), "file2.txt", "v1\n", "second commit");
    commit_file(dir.path(), "file3.txt", "v1\n", "third commit");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let options = CompareOptions { limit: 100 };
    let compare = repo.compare(&first_sha, "HEAD", &options).expect("should compare");
    assert_eq!(compare.base, first_sha);
    assert_eq!(compare.target, "HEAD");
    assert!(!compare.changes.is_empty(), "should have changes between commits");
    let changed_files: Vec<&str> = compare.changes.iter().map(|c| c.path.as_str()).collect();
    assert!(changed_files.contains(&"file2.txt"), "file2.txt should be in changes: {:?}", changed_files);
    assert!(changed_files.contains(&"file3.txt"), "file3.txt should be in changes: {:?}", changed_files);
    for change in &compare.changes {
        assert_eq!(change.change_type, wonder_git::ChangeType::Added);
    }
}

#[test]
fn test_git_head_commit() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "v1\n", "initial commit");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let head = repo.head_commit().expect("should get head commit");
    assert!(head.is_some());
    let sha = head.unwrap();
    assert!(sha.len() <= 7, "short SHA should be <= 7 chars, got {}", sha.len());
}

#[test]
fn test_git_branch() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    init_git_repo(dir.path());
    commit_file(dir.path(), "file1.txt", "v1\n", "initial commit");

    let repo = GitRepo::open(dir.path()).expect("should open repo");
    let branch = repo.branch().expect("should get branch");
    assert!(branch.is_some());
    let branch_name = branch.unwrap();
    assert!(branch_name == "master" || branch_name == "main", "unexpected branch: {}", branch_name);
}

#[test]
fn test_git_not_a_repo() {
    let dir = tempfile::tempdir().expect("failed to create temp dir");
    let result = GitRepo::open(dir.path());
    assert!(result.is_err());
    match result.unwrap_err() {
        wonder_git::GitError::NotARepository(_) => {}
        _ => panic!("expected NotARepository error"),
    }
}

#[test]
fn test_change_type_display() {
    assert_eq!(wonder_git::ChangeType::Added.to_string(), "added");
    assert_eq!(wonder_git::ChangeType::Modified.to_string(), "modified");
    assert_eq!(wonder_git::ChangeType::Deleted.to_string(), "deleted");
    assert_eq!(wonder_git::ChangeType::Renamed.to_string(), "renamed");
    assert_eq!(wonder_git::ChangeType::Unknown.to_string(), "unknown");
}
