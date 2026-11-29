#!/usr/bin/env bash
# Budget gate (protected by the constitution). Estimates this month's GitHub Actions minutes from the run
# records and tells a heavy workflow to skip a scheduled run once usage reaches the throttle line (75% of the
# free 2,000 minutes) or is projected to exceed the month. Runs the owner starts by hand still go ahead below
# the stop line (90%); runs the engine starts itself (ORIGIN=engine) are budgeted like scheduled ones. Writes skip=1 to $GITHUB_ENV when the run should be skipped.
set -euo pipefail
limit=2000; throttle=1500; stop=1800
start=$(date -u +%Y-%m-01)
m=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?created=>=$start&per_page=100" --paginate \
  -q '.workflow_runs[] | select(.run_started_at != null) | (((.updated_at|fromdateiso8601) - (.run_started_at|fromdateiso8601))/60 | ceil | if . < 1 then 1 else . end)' | awk '{s+=$1} END {print s+0}')
day=$(date -u +%-d); days=$(date -u -d "$(date -u +%Y-%m-01) +1 month -1 day" +%-d)
proj=$(( m * days / (day > 1 ? day - 1 : 1) ))
echo "Actions minutes this month (estimate): $m of $limit, projected $proj"
skip=0
if [ "$m" -ge "$stop" ]; then skip=1
elif { [ "${GITHUB_EVENT_NAME:-}" = schedule ] || [ "${ORIGIN:-}" = engine ]; } && { [ "$m" -ge "$throttle" ] || [ "$proj" -ge "$limit" ]; }; then skip=1; fi
if [ "$skip" = 1 ]; then echo "Budget gate: this run is skipped to stay inside the free limit."; echo "skip=1" >> "$GITHUB_ENV"; echo "Budget gate: skipped ($m of $limit minutes used, projected $proj)." >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; fi
echo "skip=$skip" >> "${GITHUB_OUTPUT:-/dev/null}"
