# For each line, remove trailing whitespace and replace leading whitespace with
# tabs.
# For rech file, strip trailing newlines.
sed -E 's/\s$//g; :A; s/^(\t*)(  )/\1\t/; tA' "$1" | sed -z 's/\n*$//' > "$1.format-tmp"
mv "$1.format-tmp" "$1"