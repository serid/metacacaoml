# For each line:
# 1. Remove trailing whitespace.
# 2. Replace indentation with from whitespace to tabs.
# 3. Replace inner tabs with whitespace.
# For each file, strip trailing newlines.
sed -E 's/\s$//g;
	:ConvertLeading; s/^(\t*)(  )/\1\t/; tConvertLeading;
	:ConvertInner; s/^(\t*)([^\t]+)\t/\1\2  /; tConvertInner' "$1" | sed -z 's/\n*$//' > "$1.format-tmp"
mv "$1.format-tmp" "$1"