#!/bin/sh
set -eu
cd "$(dirname "$0")"
developer_dir=$(xcode-select -p)
frameworks="$developer_dir/Library/Developer/Frameworks"
if [ -d "$frameworks/Testing.framework" ]; then
  # The standalone Command Line Tools ship Swift Testing outside the SDK search path.
  exec swift test --disable-xctest -Xswiftc -F -Xswiftc "$frameworks" \
    -Xswiftc -plugin-path -Xswiftc "$developer_dir/usr/lib/swift/host/plugins/testing" \
    -Xlinker -F -Xlinker "$frameworks" -Xlinker -rpath -Xlinker "$frameworks" "$@"
fi
exec swift test "$@"
