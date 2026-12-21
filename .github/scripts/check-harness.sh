#!/usr/bin/env bash
set -euo pipefail

unverified() {
  echo "::error::Harness unverified. $1"
  echo "Harness unverified. $1" >> "$GITHUB_STEP_SUMMARY" || true
  exit 2
}

base=${1:-}
# A first push or manual dispatch has no previous tip. Do not silently
# substitute the last commit for a potentially multi-commit change.
if [[ -z "$base" || "$base" == 0000000000000000000000000000000000000000 ]]; then
  base="refs/remotes/origin/${DEFAULT_BRANCH:-main}"
fi
# An integration ref containing HEAD is valid for full-tree verify --ci.
# Our changed-file gate would silently skip lint on that empty diff.
if ! ancestor=$(git merge-base HEAD "$base" 2>/dev/null) || [[ "$ancestor" == "$(git rev-parse HEAD)" ]]; then
  unverified "No usable comparison base. Fetch the previous tip or run against a branch with a distinct merge base."
fi
if [[ "$base" == refs/remotes/origin/* ]]; then
  base=$ancestor
fi

report="$RUNNER_TEMP/harness.json"
status=0
# Default verify lints changed JS/TS and runs the size and baseline ratchets.
# --ci (required by --result-file) includes unrelated existing violations.
# --advisory would also turn confirmed findings into process exit 0.
timeout -k 5s 120s node_modules/.bin/od-harness verify --base "$base" --format json \
  > "$report" 2> "$report.stderr" || status=$?

# Never interpret diagnostics or filenames as workflow commands.
token=$(node -p 'crypto.randomUUID()') || unverified "Node.js could not start."
echo "::stop-commands::$token"
cat "$report" "$report.stderr" || true
printf '\n::%s::\n' "$token"

# Default verify writes a single JSON report for clean and findings.
# Exit 2 can occur before a report exists. Never infer success from stdout.
case "$status" in
  0|1)
    jq -se --argjson status "$status" '
      length == 1 and (.[0] |
        .exitCode == $status and .ok == ($status == 0) and
        (.diagnostics | type == "array") and
        (if $status == 0 then all(.diagnostics[]; .severity == "notice")
         else any(.diagnostics[]; .severity != "notice" and (.kind | type == "string"))
         end)
      )' "$report" >/dev/null ||
      unverified "Invalid or inconsistent od-harness report (exit $status). See the verification log."
    if [[ "$status" == 0 ]]; then exit 0; fi
    ;;
  2) unverified "od-harness could not complete verification (exit 2). See the verification log." ;;
  *) unverified "od-harness failed to start or finish (exit $status). See the verification log." ;;
esac

jq -r '
  def cell: gsub("[|`\r\n]"; " ") | "`\(.)`";
  # Grouped counts have no source location. The JSON reporter gives them line 1.
  def location: if .kind == "lint" and .column == null then "file-wide" else .line end;
  [.diagnostics[] | select(.severity != "notice")]
  | "### Harness (\(length) diagnostics)\n",
    "| Rule | File | Line |", "| --- | --- | ---: |",
    (.[:200][] | "| \((.rule // .kind) | cell) | \((.file | if . == "" then "(repository)" else . end) | cell) | \(location) |"),
    (if length > 200 then "\nShowing the first 200 diagnostics. See the log for the full report." else empty end)
' "$report" >> "$GITHUB_STEP_SUMMARY" || true
echo "::error::Harness found violations. Run npm run verify locally."
exit 1
