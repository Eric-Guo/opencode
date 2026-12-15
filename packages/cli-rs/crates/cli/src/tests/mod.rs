mod output;
mod parse;
mod tree;

// C00-typescript-extensions: keep the recordings complete and compare the shared CLI surface.
fn typescript_only(path: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match path {
        "opencode" => (&["nexus", "task"], &[]),
        "opencode debug" => (&["agent"], &[]),
        "opencode run" => (&[], &["workspace-sharing", "request-id", "detach", "message-id"]),
        "opencode serve" => (&[], &["workspace-sharing", "allow-remote-audio"]),
        "opencode session list" => (&[], &["workspace-sharing"]),
        _ => (&[], &[]),
    }
}

pub(crate) fn shared_commands() -> serde_json::Value {
    fn visit(path: &str, node: &mut serde_json::Value) {
        let (commands, flags) = typescript_only(path);
        node["flags"].as_array_mut().unwrap().retain(|flag| !flags.contains(&flag["name"].as_str().unwrap()));
        let children = node["commands"].as_array_mut().unwrap();
        children.retain(|child| !commands.contains(&child["name"].as_str().unwrap()));
        for child in children {
            visit(&format!("{path} {}", child["name"].as_str().unwrap()), child);
        }
    }
    let mut fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/fixtures/commands.json")).unwrap();
    visit("opencode", &mut fixture["root"]);
    fixture
}

#[test]
fn service_set_keeps_the_value_out_of_the_logged_arguments() {
    let cases: [(&[&str], &[&str]); 4] = [
        (&["service", "set", "password", "not-in-log"], &["service", "set", "password", "<redacted>"]),
        (
            &["service", "set", "env", "PROVIDER_KEY", "not-in-log"],
            &["service", "set", "env", "PROVIDER_KEY", "<redacted>"],
        ),
        (
            &["--server", "http://127.0.0.1:9", "service", "set", "password", "not-in-log"],
            &["--server", "http://127.0.0.1:9", "service", "set", "password", "<redacted>"],
        ),
        (&["service", "get", "password"], &["service", "get", "password"]),
    ];
    for (args, logged) in cases {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        assert_eq!(crate::logged_args(&args), logged);
    }
}

#[test]
fn secret_flags_keep_their_values_out_of_the_logged_arguments() {
    let cases: [(&[&str], &[&str]); 5] = [
        (
            &["auth", "login", "openai", "--answer", "key=sk-1", "--answer=org=org-2"],
            &["auth", "login", "openai", "--answer", "<redacted>", "--answer=<redacted>"],
        ),
        (
            &["mcp", "add", "s", "--url", "https://x", "--header", "Authorization=Bearer t", "--env=KEY=v"],
            &["mcp", "add", "s", "--url", "https://x", "--header", "<redacted>", "--env=<redacted>"],
        ),
        (
            &["api", "POST", "/session", "-H", "Authorization:Basic a", "-H=X:b", "-d", "{}", "--data={}"],
            &["api", "POST", "/session", "-H", "<redacted>", "-H=<redacted>", "-d", "<redacted>", "--data=<redacted>"],
        ),
        (
            &["api", "POST", "/session", "--H", "X:a", "--d={}"],
            &["api", "POST", "/session", "--H", "<redacted>", "--d=<redacted>"],
        ),
        (
            &["mcp", "add", "s", "--url", "https://u:p@x.dev/mcp?apiKey=k", "--server=http://u@127.0.0.1:9"],
            &["mcp", "add", "s", "--url", "https://x.dev/mcp?<redacted>", "--server=http://127.0.0.1:9"],
        ),
    ];
    for (args, logged) in cases {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        assert_eq!(crate::logged_args(&args), logged);
    }
}

/// The first line where `expected` and `actual` differ, with its neighbors, for a readable failure.
fn lines_diff(expected: &str, actual: &str) -> String {
    let expected: Vec<&str> = expected.split('\n').collect();
    let actual: Vec<&str> = actual.split('\n').collect();
    let index =
        (0..expected.len().max(actual.len())).find(|index| expected.get(*index) != actual.get(*index)).unwrap_or(0);
    let around = |lines: &[&str]| {
        lines
            .iter()
            .enumerate()
            .skip(index.saturating_sub(2))
            .take(5)
            .map(|(index, line)| format!("  {:4} {line:?}", index + 1))
            .collect::<Vec<_>>()
            .join("\n")
    };
    format!("TypeScript:\n{}\nRust:\n{}", around(&expected), around(&actual))
}
