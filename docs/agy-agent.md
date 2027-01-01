# Antigravity in a local BAT workspace

1. Install a version of the Antigravity CLI that supports `agy acp`. Sign in from a terminal with `agy login`.
2. Open a local profile in BAT. If you just installed the CLI, restart BAT so it picks up the new executable.
3. Open the new terminal menu and select **Antigravity Agent**. In a Git repository, **Antigravity Agent (Worktree)** starts in a separate checkout. If creation fails, BAT does not run the agent in the original checkout.
4. Send a message. Use the stop button to interrupt a turn. Answer tool permission requests in the panel. The CLI's own policies still apply.
5. Use the conversation list to reopen earlier work when the CLI supports listing and loading sessions. Model choices and available commands come from the running CLI.

BAT launches `agy acp` over stdio and uses the CLI's existing credentials. It does not install the CLI or collect a login token. The menu only offers the preset when BAT can find `agy` locally. Check the PATH inherited by BAT if it is missing.

This integration is local to the desktop. It does not add a remote or mobile session type.
