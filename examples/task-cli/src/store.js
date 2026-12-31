import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const PRIORITIES = ["low", "medium", "high"];
export const FILTERS = ["all", "open", "done"];

export class TaskError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TaskError";
    this.code = code;
  }
}

function cleanTitle(title) {
  if (typeof title !== "string") throw new TaskError("INVALID_TITLE", "Task title must be text.");
  const value = title.trim();
  if (!value) throw new TaskError("INVALID_TITLE", "Task title is required.");
  if (value.length > 120) throw new TaskError("INVALID_TITLE", "Task title must be 120 characters or fewer.");
  return value;
}

function cleanPriority(priority) {
  if (priority === undefined) return "medium";
  const value = String(priority).toLowerCase();
  if (!PRIORITIES.includes(value)) {
    throw new TaskError("INVALID_PRIORITY", "Priority must be one of: " + PRIORITIES.join(", ") + ".");
  }
  return value;
}

export class TaskStore {
  constructor(filePath) {
    if (!filePath) throw new TaskError("INVALID_FILE", "Task file path is required.");
    this.filePath = filePath;
  }

  load() {
    if (!existsSync(this.filePath)) return { nextId: 1, tasks: [] };
    let data;
    try {
      data = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch {
      throw new TaskError("CORRUPT_FILE", "Cannot read task file: " + this.filePath);
    }
    if (!data || !Array.isArray(data.tasks) || !Number.isInteger(data.nextId) || data.nextId < 1) {
      throw new TaskError("CORRUPT_FILE", "Invalid task file format: " + this.filePath);
    }
    return data;
  }

  save(data) {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = this.filePath + ".tmp-" + process.pid + "-" + Math.random().toString(16).slice(2);
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, this.filePath);
  }

  add(title, options = {}) {
    const data = this.load();
    const task = {
      id: data.nextId,
      title: cleanTitle(title),
      priority: cleanPriority(options.priority),
      done: false,
      createdAt: new Date().toISOString(),
    };
    data.nextId += 1;
    data.tasks.push(task);
    this.save(data);
    return task;
  }

  list(options = {}) {
    const filter = options.filter ?? "all";
    if (!FILTERS.includes(filter)) throw new TaskError("INVALID_FILTER", "Filter must be one of: " + FILTERS.join(", ") + ".");
    const data = this.load();
    if (filter === "open") return data.tasks.filter((task) => !task.done);
    if (filter === "done") return data.tasks.filter((task) => task.done);
    return data.tasks;
  }

  complete(id) {
    const data = this.load();
    const task = data.tasks.find((item) => item.id === id);
    if (!task) throw new TaskError("NOT_FOUND", "Task " + id + " was not found.");
    if (!task.done) {
      task.done = true;
      task.completedAt = new Date().toISOString();
      this.save(data);
    }
    return task;
  }

  remove(id) {
    const data = this.load();
    const index = data.tasks.findIndex((item) => item.id === id);
    if (index === -1) throw new TaskError("NOT_FOUND", "Task " + id + " was not found.");
    const removed = data.tasks.splice(index, 1)[0];
    this.save(data);
    return removed;
  }

  stats() {
    const tasks = this.load().tasks;
    const done = tasks.filter((task) => task.done).length;
    return { total: tasks.length, open: tasks.length - done, done };
  }
}
