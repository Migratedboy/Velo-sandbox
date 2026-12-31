# task-cli

Small offline task manager for the terminal. It uses only Node.js built-in modules and stores tasks in a JSON file.

## Run

    node bin/task.js add "Write release notes" --priority high --file tasks.json
    node bin/task.js add "Run tests" --file tasks.json
    node bin/task.js list --file tasks.json
    node bin/task.js list --open --file tasks.json
    node bin/task.js done 1 --file tasks.json
    node bin/task.js stats --json --file tasks.json
    node bin/task.js remove 2 --file tasks.json

Set `TASK_FILE` to choose the storage file without `--file`. The default is `tasks.json` in the current directory.

## Test

    node --test

The test suite covers task validation, JSON persistence, filtering, completion, removal, stats, CLI output, error codes, and the `TASK_FILE` environment variable.
