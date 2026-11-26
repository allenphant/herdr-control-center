#!/usr/bin/env bash

# Mirror Claude Code's official statusline JSON for Pane Relay, then preserve
# the user's previous statusline command. Every failure is intentionally open.
set +e

project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)
snapshot_path="$project_root/data/claude-quota.json"
upstream_path="$project_root/data/claude-statusline-upstream.json"
payload=$(cat)

# Every Claude session shares this one snapshot file, and an idle session keeps
# re-sending the quota it saw on its last API response. So each window is merged:
# the later reset time wins; within the same window the higher usage wins (usage
# only grows until the window resets). A payload that is older in any window it
# carries only contributes its newer windows, and one that adds nothing leaves the
# file (and so its observation time) untouched.
merge_filter='
  def newer($a; $b):
    if $a == null then $b elif $b == null then $a
    elif (($a.resets_at // 0) - ($b.resets_at // 0)) > 300 then $a
    elif (($b.resets_at // 0) - ($a.resets_at // 0)) > 300 then $b
    elif ($a.used_percentage // 0) > ($b.used_percentage // 0) then $a
    else $b end;
  .rate_limits as $in
  | select($in.five_hour // $in.seven_day)
  | ($old + $in
     + {five_hour: newer($old.five_hour; $in.five_hour),
        seven_day: newer($old.seven_day; $in.seven_day)}
     | with_entries(select(.value != null))) as $merged
  | select($merged != $old
      or (($in.five_hour == null or $in.five_hour == $merged.five_hour)
          and ($in.seven_day == null or $in.seven_day == $merged.seven_day)))
  | .rate_limits = $merged
'

if [ -n "$project_root" ] && [ -n "$payload" ]; then
  mkdir -p "$project_root/data" 2>/dev/null
  (
    flock -w 2 9 || exit 0
    # Claude Code may kill a running status line command; drop what that left over.
    find "$project_root/data" -maxdepth 1 -name '.claude-quota.??????' -mmin +1 -delete 2>/dev/null
    old=$(jq -c '.rate_limits | objects' "$snapshot_path" 2>/dev/null)
    merged=$(printf '%s' "$payload" | jq -c --argjson old "${old:-{\}}" "$merge_filter" 2>/dev/null)
    [ -n "$merged" ] || exit 0
    temp_path=$(mktemp "$project_root/data/.claude-quota.XXXXXX" 2>/dev/null) || exit 0
    trap 'rm -f "$temp_path"' EXIT
    trap 'exit 0' HUP INT TERM
    printf '%s\n' "$merged" > "$temp_path" 2>/dev/null &&
      chmod 600 "$temp_path" 2>/dev/null &&
      mv "$temp_path" "$snapshot_path" 2>/dev/null
  ) 9>"$project_root/data/claude-quota.lock" 2>/dev/null
fi

upstream=$(jq -r '.command // empty' "$upstream_path" 2>/dev/null)
if [ -n "$upstream" ]; then
  printf '%s' "$payload" | bash -lc "$upstream"
else
  printf '%s' "$payload" | jq -r '
    .model.display_name as $model |
    .rate_limits.five_hour.used_percentage as $used |
    if $used == null then "[\($model)]"
    else "[\($model)] · 5h \(100 - $used | floor)% left"
    end
  ' 2>/dev/null
fi

exit 0
