/**
 * "Did the host actually load the code I just edited?"
 *
 * A linked package is never re-read by the host's hot reload, so the plugin can
 * sit at version X in memory while the disk says Y — every new button then does
 * nothing and looks like a bug. The apply events are the only honest record of
 * what got loaded, so the CLI reads them back and compares.
 */

export function lastApplyVersion(eventsText) {
  if (!eventsText) return "";
  const lines = eventsText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt && evt.kind === "apply") return String(evt.version || "");
  }
  return "";
}
