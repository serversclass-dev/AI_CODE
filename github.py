
import os
import subprocess
import getpass
import tempfile
from pathlib import Path

USERNAME = "serversclass-dev"
REPOSITORY = "AI_CODE"
BRANCH = "main"
REPO_URL = f"https://github.com/{USERNAME}/{REPOSITORY}.git"

def run(cmd, env=None):
    subprocess.run(cmd, check=True, env=env)

def main():
    if not Path(".git").exists():
        print("ERROR: Not inside a Git repository.")
        return

    print("GitHub Push: serversclass-dev/oilsystem2")

    email = input("Enter your GitHub email: ").strip()
    token = getpass.getpass("Enter your NEW GitHub token: ")

    if not email or not token:
        print("Missing email or token.")
        return

    run(["git", "config", "user.name", USERNAME])
    run(["git", "config", "user.email", email])

    current = subprocess.check_output(
        ["git", "branch", "--show-current"], text=True
    ).strip()

    if current != BRANCH:
        print("ERROR: Current branch is not main.")
        return

    print("\nSetting remote repository...")
    remotes = subprocess.check_output(
        ["git", "remote"], text=True
    ).splitlines()

    if "origin" in remotes:
        run(["git", "remote", "set-url", "origin", REPO_URL])
    else:
        run(["git", "remote", "add", "origin", REPO_URL])

    run(["git", "status", "--short"])

    if input("\nStage ALL files? (yes/no): ").lower() != "yes":
        return

    run(["git", "add", "-A"])

    run(["git", "status", "--short"])

    if input("\nCommit and push? (yes/no): ").lower() != "yes":
        return

    subprocess.run(
        ["git", "commit", "-m", "Update full project files"],
        check=True
    )

    with tempfile.TemporaryDirectory() as temp:
        helper = Path(temp) / "askpass.sh"
        helper.write_text(
            '#!/bin/sh\n'
            'case "$1" in\n'
            '  *Username*) echo "$GITHUB_USERNAME" ;;\n'
            '  *) echo "$GITHUB_TOKEN" ;;\n'
            'esac\n'
        )
        helper.chmod(0o700)

        env = os.environ.copy()
        env["GIT_ASKPASS"] = str(helper)
        env["GIT_TERMINAL_PROMPT"] = "0"
        env["GITHUB_USERNAME"] = USERNAME
        env["GITHUB_TOKEN"] = token
        env["GIT_CONFIG_COUNT"] = "1"
        env["GIT_CONFIG_KEY_0"] = "credential.helper"
        env["GIT_CONFIG_VALUE_0"] = ""

        print("\nUploading to GitHub...")
        run(["git", "push", "-u", "origin", BRANCH], env)

    print("\nSUCCESS! Push completed.")
    print(REPO_URL)

if __name__ == "__main__":
    main()