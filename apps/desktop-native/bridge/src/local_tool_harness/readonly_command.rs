use serde_json::Value;

/// Conservatively classifies whether a typed `run_command` invocation is strictly
/// read-only so a subsequent model failure does not falsely claim a write occurred.
/// Unknown executables, shell wrappers, and ambiguous flags return `false`.
pub(crate) fn is_readonly_run_command(arguments: &Value) -> bool {
    let Some(argv) = arguments.get("command").and_then(Value::as_array) else {
        return false;
    };
    let Some(parts) = argv
        .iter()
        .map(Value::as_str)
        .collect::<Option<Vec<_>>>()
        .filter(|items| !items.is_empty())
    else {
        return false;
    };
    let executable = parts[0].rsplit('/').next().unwrap_or(parts[0]);
    let args = &parts[1..];

    match executable {
        "pwd" | "whoami" | "date" | "uname" | "ls" | "wc" | "head" | "tail" | "cat" | "nl"
        | "stat" | "readlink" | "realpath" | "basename" | "dirname" | "which" | "type" | "file"
        | "du" | "df" | "echo" | "printf" | "printenv" | "grep" | "ag" | "fd" | "jq" => true,
        "rg" => !args
            .iter()
            .any(|arg| *arg == "--pre" || arg.starts_with("--pre=")),
        "find" => !args.iter().any(|arg| {
            matches!(
                *arg,
                "-exec"
                    | "-execdir"
                    | "-ok"
                    | "-okdir"
                    | "-delete"
                    | "-fls"
                    | "-fprint"
                    | "-fprint0"
                    | "-fprintf"
            )
        }),
        "plutil" => args.first().copied() == Some("-p"),
        "git" => is_readonly_git_args(args),
        _ => false,
    }
}

fn is_readonly_git_args(args: &[&str]) -> bool {
    // Skip safe leading read-only global flags like `-C <path>` or `--no-pager`.
    let mut index = 0;
    while index < args.len() {
        match args[index] {
            "--no-pager" | "-p" | "--paginate" => index += 1,
            "-C" if index + 1 < args.len() => index += 2,
            _ => break,
        }
    }
    let Some(&subcommand) = args.get(index) else {
        return false;
    };
    let rest = &args[index + 1..];
    match subcommand {
        "status" | "log" | "diff" | "show" | "rev-parse" | "ls-files" | "ls-tree" | "cat-file"
        | "describe" | "shortlog" | "blame" | "grep" => true,
        "branch" => rest.iter().all(|arg| {
            matches!(
                *arg,
                "--show-current"
                    | "-a"
                    | "--all"
                    | "-r"
                    | "--remotes"
                    | "-v"
                    | "-vv"
                    | "--verbose"
                    | "--list"
                    | "--no-color"
                    | "--color"
            )
        }),
        "tag" => rest.iter().all(|arg| {
            matches!(
                *arg,
                "-l" | "--list" | "-n" | "--sort" | "--no-color" | "--color"
            )
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_readonly_run_commands_conservatively() {
        for cmd in [
            json!({"command": ["git", "status", "--short"]}),
            json!({"command": ["git", "--no-pager", "log", "-n", "5"]}),
            json!({"command": ["git", "-C", "apps/desktop-native", "diff"]}),
            json!({"command": ["git", "branch", "--show-current"]}),
            json!({"command": ["rg", "-n", "autopilot", "src"]}),
            json!({"command": ["find", "src", "-name", "*.rs"]}),
            json!({"command": ["cat", "package.json"]}),
            json!({"command": ["ls", "-la"]}),
        ] {
            assert!(is_readonly_run_command(&cmd), "expected read-only: {cmd}");
        }

        for cmd in [
            json!({"command": ["git", "commit", "-m", "hi"]}),
            json!({"command": ["git", "branch", "new-branch"]}),
            json!({"command": ["git", "tag", "v1.0"]}),
            json!({"command": ["git", "checkout", "main"]}),
            json!({"command": ["find", ".", "-delete"]}),
            json!({"command": ["find", ".", "-exec", "rm", "{}", ";"]}),
            json!({"command": ["rg", "--pre", "sh", "foo"]}),
            json!({"command": ["sh", "-c", "ls"]}),
            json!({"command": ["rm", "-rf", "tmp"]}),
            json!({"command": ["swift", "test"]}),
            json!({"command": ["cargo", "build"]}),
            json!({"command": []}),
        ] {
            assert!(
                !is_readonly_run_command(&cmd),
                "expected effectful/non-readonly: {cmd}"
            );
        }
    }
}
