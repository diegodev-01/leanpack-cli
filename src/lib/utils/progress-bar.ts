import * as readline from "node:readline";

export function createProgressBar() {
  const barWidth = 24;
  let lastText = "";
  const isTty = Boolean(process.stdout.isTTY);

  const render = (percent: number, label: string) => {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    const filled = Math.round((clamped / 100) * barWidth);
    const empty = barWidth - filled;
    const bar = `${"█".repeat(filled)}${"░".repeat(empty)}`;
    const maxCols = (process.stdout.columns ?? 80) - 2;

    const base = `[${bar}] ${String(clamped).padStart(3, " ")}%`;
    const suffix = label ? ` ${label}` : "";
    let line = `${base}${suffix}`;

    if (line.length > maxCols) {
      line = `${line.slice(0, Math.max(10, maxCols - 1))}…`;
    }

    if (isTty) {
      readline.cursorTo(process.stdout, 0);
      readline.clearLine(process.stdout, 0);
      process.stdout.write(line);
    } else if (line !== lastText) {
      lastText = line;
      console.log(line);
    }
  };

  return {
    update(percent: number, label = "") {
      render(percent, label);
    },
    stop() {
      if (isTty) {
        readline.cursorTo(process.stdout, 0);
        readline.clearLine(process.stdout, 0);
      }
    },
  };
}