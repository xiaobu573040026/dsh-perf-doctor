/**
 * CHANGELOG insertion, kept as a pure function so it can be tested without
 * running the whole release script.
 *
 * The file is newest-first. A new section therefore belongs directly under
 * `## [Unreleased]`. When Unreleased is the last section there is nothing after
 * it, and appending would silently produce release order — that bug shipped 0.5.0
 * and 0.5.1 below the 0.1.0 section before it was noticed.
 */

export function insertSection(changelog, version, section) {
  if (changelog.includes(`## [${version}]`)) return changelog;

  const uIdx = changelog.indexOf("## [Unreleased]");
  if (uIdx >= 0) {
    const afterUnreleased = changelog.indexOf("\n## [", uIdx + 5);
    if (afterUnreleased === -1) {
      return `${changelog.slice(0, uIdx)}${section}\n\n${changelog.slice(uIdx)}`;
    }
    const at = afterUnreleased + 1;
    return `${changelog.slice(0, at)}${section}\n${changelog.slice(at)}`;
  }

  const first = changelog.search(/\n## \[/);
  const at = first === -1 ? changelog.length : first + 1;
  return `${changelog.slice(0, at)}${section}\n\n${changelog.slice(at)}`;
}
