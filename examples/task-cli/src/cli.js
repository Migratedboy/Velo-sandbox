import { TaskError, TaskStore } from "./store.js";

export const HELP = [
  "task - small offline task manager",
  "",
  "Usage:",
  "  task add <title> [--priority low|medium|high] [--file PATH]",
  "  task list [--open|--done|--all] [--file PATH]",
  "  task done <id> [--file PATH]",
  "  task remove <id> [--file PATH]",
  "  task stats [--file PATH]",
  "",
  "Options:",
  "  --file PATH      JSON storage file (default: ./tasks.json or TASK_FILE)",
  "  --json           Print JSON output",
  "  --priority P     low, medium, or high (default: medium)",
].join("\n");

const OPTIONS_WITH_VALUE = new Set(["--file", "--priority"]);

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (OPTIONS_WITH_VALUE.has(item)) {
      const value = argv[i + 1];
      if (value === undefined) throw new TaskError("USAGE", item + " needs a value.");
      flags[item.slice(2)] = value;
      i += 1;
    } else if (item === "--json") {
      flags.json = true;
    } else if (item === "--open" || item === "--done" || item === "--all") {
      flags.filter = item.slice(2);
    } else if (item === "--help" || item === "-h") {
      flags.help = true;
    } else if (item.startsWith("--")) {
      throw new TaskError("USAGE", "Unknown option: " + item);
    } else {
      args.push(item);
    }
  }
  return { args, flags };
}

export function formatTasks(tasks) {
  if (tasks.length === 0) return "No tasks.";
  return tasks
    .map((task) => task.id + ". [" + (task.done ? "x" : " ") + "] (" + task.priority + ") " + task.title)
    .join("\n");
}

export function run(argv, io = {}, env = process.env) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  try {
    const { args, flags } = parseArgs(argv);
    const command = args.shift();
    if (!command || command === "help" || flags.help) {
      stdout(HELP);
      return 0;
    }
    const file = flags.file ?? env.TASK_FILE ?? "tasks.json";
    const store = new TaskStore(file);
    if (command === "add") {
      const title = args.join(" ");
      if (!title) throw new TaskError("USAGE", "Usage: task add <title> [--priority low|medium|high]");
      const task = store.add(title, { priority: flags.priority });
      stdout(flags.json ? JSON.stringify(task) : "Added task " + task.id + ": " + task.title);
      return 0;
    }
    if (command === "list") {
      const tasks = store.list({ filter: flags.filter ?? "all" });
      stdout(flags.json ? JSON.stringify(tasks, null, 2) : formatTasks(tasks));
      return 0;
    }
    if (command === "done" || command === "remove") {
      const id = Number(args[0]);
      if (!Number.isInteger(id) || id < 1) throw new TaskError("USAGE", "Usage: task " + command + " <id>");
      const task = command === "done" ? store.complete(id) : store.remove(id);
      const message = command === "done" ? "Completed task " + task.id + ": " + task.title : "Removed task " + task.id + ": " + task.title;
      stdout(flags.json ? JSON.stringify(task) : message);
      return 0;
    }
    if (command === "stats") {
      const stats = store.stats();
      stdout(flags.json ? JSON.stringify(stats) : stats.total + " total, " + stats.open + " open, " + stats.done + " done");
      return 0;
    }
    throw new TaskError("USAGE", "Unknown command: " + command);
  } catch (error) {
    if (error instanceof TaskError) {
      stderr("error: " + error.message);
      return error.code === "USAGE" ? 2 : 1;
    }
    stderr("error: " + (error && error.message ? error.message : String(error)));
    return 1;
  }
}
