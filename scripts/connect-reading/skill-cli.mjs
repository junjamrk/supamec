// Make a temporary offline peer for the original skills regression. Its
// sandbox permits one Mach-O executable and does not allow an interpreter.
// Usage: node scripts/connect-reading/skill-cli.mjs /tmp/<unique-run>/bin
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

const source = String.raw`
#import <Foundation/Foundation.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// NSString's path resolution can abbreviate /private/tmp to /tmp. The
// sandbox and Node both use the canonical POSIX path.
static BOOL canonical(NSString *path) {
  char resolved[PATH_MAX];
  return path && realpath(path.fileSystemRepresentation, resolved) &&
    !strcmp(path.fileSystemRepresentation, resolved);
}

// Only the two skill roots under the demo HOME are inputs. Reject aliases,
// which include the separate mirror a user-facing tool may create.
static NSArray *scan(NSString *home, NSSet *disabled) {
  NSFileManager *fs = NSFileManager.defaultManager;
  NSMutableArray *skills = [NSMutableArray array];
  for (NSString *relative in @[@".codex/skills", @".agents/skills"]) {
    NSString *base = [home stringByAppendingPathComponent:relative];
    if (!canonical(base)) continue;
    NSArray *dirs = [fs contentsOfDirectoryAtPath:base error:NULL];
    for (NSString *dir in [dirs sortedArrayUsingSelector:@selector(compare:)]) {
      if ([dir hasPrefix:@"."]) continue;
      NSString *path = [[base stringByAppendingPathComponent:dir] stringByAppendingPathComponent:@"SKILL.md"];
      if (!canonical(path)) continue;
      NSDictionary *attrs = [fs attributesOfItemAtPath:path error:NULL];
      if (![attrs.fileType isEqual:NSFileTypeRegular] || attrs.fileSize > 131072) continue;
      NSString *text = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL];
      NSArray *parts = [text componentsSeparatedByString:@"---\n"];
      if (parts.count < 3 || [parts[0] length] != 0) continue;
      for (NSString *line in [parts[1] componentsSeparatedByString:@"\n"]) {
        if (![line hasPrefix:@"name: "]) continue;
        NSString *name = [[line substringFromIndex:6] stringByTrimmingCharactersInSet:
          [NSCharacterSet characterSetWithCharactersInString:@" \"'\t\r"]];
        if (name.length) [skills addObject:@{@"name":name, @"path":path, @"scope":@"user",
          @"enabled":([disabled containsObject:path] ? @NO : @YES)}];
        break;
      }
    }
  }
  return skills;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 3 || strcmp(argv[1], "app-server") || strcmp(argv[2], "--stdio")) return 64;
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSString *home = env[@"HOME"];
    NSString *root = home.stringByDeletingLastPathComponent;
    if (![home.lastPathComponent isEqual:@"home"] ||
        ![root.lastPathComponent hasPrefix:@"supamec-demo-"] ||
        !([root hasPrefix:@"/private/tmp/"] || [root hasPrefix:@"/private/var/folders/"]) ||
        !canonical(home) ||
        ![env[@"CODEX_HOME"] isEqual:[home stringByAppendingPathComponent:@".codex"]] ||
        ![env[@"TMPDIR"] isEqual:[root stringByAppendingPathComponent:@"cli-temp"]] ||
        ![env[@"CODEX_SANDBOX_NETWORK_DISABLED"] isEqual:@"1"]) return 65;
    NSString *cwd = [root stringByAppendingPathComponent:@"workspace"];
    if (![NSFileManager.defaultManager.currentDirectoryPath isEqual:cwd]) return 65;
    NSMutableSet *disabled = [NSMutableSet set];
    char line[16384];
    while (fgets(line, sizeof line, stdin)) @autoreleasepool {
      NSData *data = [NSData dataWithBytes:line length:strlen(line)];
      NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
      if (![request isKindOfClass:NSDictionary.class]) return 66;
      NSString *method = request[@"method"];
      if ([method isEqual:@"initialized"]) continue;
      NSNumber *identifier = request[@"id"];
      if (![identifier isKindOfClass:NSNumber.class]) return 66;
      NSDictionary *params = request[@"params"];
      NSDictionary *result = nil;
      if ([method isEqual:@"initialize"]) {
        result = @{@"userAgent":@"offline-skill-fixture"};
      } else if ([method isEqual:@"skills/config/write"] && [params isKindOfClass:NSDictionary.class]) {
        NSString *path = params[@"path"];
        NSNumber *enabled = params[@"enabled"];
        if (![[scan(home, disabled) valueForKey:@"path"] containsObject:path] ||
            ![enabled isKindOfClass:NSNumber.class]) return 67;
        if (enabled.boolValue) [disabled removeObject:path];
        else [disabled addObject:path];
        result = @{@"effectiveEnabled":([disabled containsObject:path] ? @NO : @YES)};
      } else if ([method isEqual:@"skills/list"] && [params isKindOfClass:NSDictionary.class] &&
                 [params[@"cwds"] isEqual:@[cwd]]) {
        result = @{@"data":@[@{@"cwd":cwd, @"errors":@[], @"skills":scan(home, disabled)}]};
      } else return 68;
      NSData *reply = [NSJSONSerialization dataWithJSONObject:@{@"id":identifier, @"result":result}
        options:0 error:NULL];
      if (!reply || fwrite(reply.bytes, 1, reply.length, stdout) != reply.length) return 69;
      putchar('\n');
      fflush(stdout);
    }
  }
  return 0;
}
`

export function buildSkillCli(directory) {
  assert.equal(process.platform, 'darwin')
  assert(directory && isAbsolute(directory), 'Pass a new absolute temporary bin directory')
  const parent = realpathSync(dirname(directory))
  const temporary = [realpathSync(tmpdir()), realpathSync('/tmp')]
  assert(temporary.some(root => parent.startsWith(root + '/')), 'Use a unique temporary parent directory')
  const folder = lstatSync(parent)
  assert(folder.isDirectory() && folder.uid === process.getuid() && !(folder.mode & 0o022))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const bin = realpathSync(directory)
  assert(!lstatSync(directory).isSymbolicLink() && dirname(bin) === parent)
  const work = mkdtempSync(join(bin, '.skill-build-'))
  const output = join(work, 'offline-skills')
  execFileSync('/usr/bin/clang', [
    '-x', 'objective-c', '-fobjc-arc', '-fno-modules', '-framework', 'Foundation', '-o', output, '-',
  ], {
    cwd: work, input: source, timeout: 60000,
    env: { HOME: work, TMPDIR: work, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
  })
  chmodSync(output, 0o700)
  const binary = join(bin, 'codex')
  // A hard link fails atomically if an earlier run already owns the name.
  linkSync(output, binary)
  return binary
}

if (import.meta.main) process.stdout.write(buildSkillCli(process.argv[2]) + '\n')
