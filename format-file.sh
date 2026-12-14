set target $argv[1]
set out (mktemp --suffix=-ff)

function cleanup_exit
	rm $out
	exit
end

# For each line:
# 1. Remove trailing whitespace.
# 2. Replace indentation with from whitespace to tabs.
# 3. Replace inner tabs with whitespace.
sed -E 's/\s+$//;
	:ConvertLeading; s/^(\t*)(  )/\1\t/; tConvertLeading;
	:ConvertInner; s/^(\t*)([^\t]+)\t/\1\2  /; tConvertInner' $target > $out
or cleanup_exit

# For each file, strip trailing newlines. -z instructs to split input
# (and stitch output) on nul bytes (there won't be any) instead of newlines.
sed -zi -E 's/\n*$//' $out; or cleanup_exit

# Most files don't change after reformatting. Only hit disk if new content is
# different.
cmp -s $target $out; set equal $status
if test $equal -eq 2; cleanup_exit; end
if test $equal -eq 1
	cat $out > $target
end
cleanup_exit