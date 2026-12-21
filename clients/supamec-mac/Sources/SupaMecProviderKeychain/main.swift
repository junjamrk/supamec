import Foundation
import Security

// Single-operation private pipe. No CLI options can select another service
// or account source. Only a successful get writes bytes to stdout.
private struct Request: Decodable {
  enum Operation: String, Decodable { case put, get, has, remove }
  struct Temporary: Decodable {
    let path: String
    let password: String
  }
  let op: Operation
  let account: String
  let scope: String
  let secret: String?
  let temporary: Temporary?
}

private enum Failure: Int32, Error {
  case missing = 3
  case badInput = 64
  case isolatedPath = 65
  case open = 66
  case verify = 67
  case unlock = 68
  case lookup = 69
  case write = 70
  case remove = 71
  case interaction = 72
}

private func existingFile(_ path: String) throws -> Bool {
  var info = stat()
  guard lstat(path, &info) == 0 else {
    if errno == ENOENT { return false }
    throw Failure.isolatedPath
  }
  guard (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == getuid(), info.st_nlink == 1 else {
    throw Failure.isolatedPath
  }
  return true
}

private func temporaryKeychain(_ target: Request.Temporary, create: Bool) throws -> SecKeychain {
  let path = target.path
  let parent = (path as NSString).deletingLastPathComponent
  let name = (path as NSString).lastPathComponent
  let env = ProcessInfo.processInfo.environment
  var dir = stat()
  guard env["MEC_NETWORK_DISABLED"] == "1", parent == env["HOME"], parent == env["CFFIXED_USER_HOME"],
        parent == env["TMPDIR"], parent == FileManager.default.currentDirectoryPath,
        parent.hasPrefix("/private/tmp/") || parent.hasPrefix("/private/var/folders/"),
        lstat(parent, &dir) == 0, (dir.st_mode & S_IFMT) == S_IFDIR, dir.st_uid == getuid(), dir.st_mode & 0o077 == 0,
        path == parent + "/" + name,
        name.range(of: #"^[\w-]+\.keychain(-db)?$"#, options: .regularExpression) != nil,
        !path.lowercased().contains("/login.keychain"), !path.utf8.contains(0),
        (24...512).contains(target.password.utf8.count) else { throw Failure.isolatedPath }
  // Private names are intentionally distinct from login and System. Never set
  // a search list or default, and never create a file during an existence query.
  let base = path.hasSuffix("-db") ? String(path.dropLast(3)) : path
  let files = [base, base + "-db"]
  let existing = try files.filter(existingFile)
  if existing.isEmpty && !create { throw Failure.missing }
  var keychain: SecKeychain?
  let count = UInt32(target.password.utf8.count)
  let status: OSStatus
  if existing.isEmpty {
    status = target.password.withCString {
      SecKeychainCreate(path, count, $0, false, nil, &keychain)
    }
  } else {
    status = SecKeychainOpen(path, &keychain)
  }
  guard status == errSecSuccess, let keychain else { throw Failure.open }
  var keychainStatus = SecKeychainStatus()
  var bytes = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
  var size = UInt32(PATH_MAX)
  guard SecKeychainGetPath(keychain, &size, &bytes) == errSecSuccess,
        files.contains(String(cString: bytes)),
        try !files.filter(existingFile).isEmpty,
        SecKeychainGetStatus(keychain, &keychainStatus) == errSecSuccess else { throw Failure.verify }
  if !existing.isEmpty {
    let result = target.password.withCString { SecKeychainUnlock(keychain, count, $0, true) }
    guard result == errSecSuccess else { throw Failure.unlock }
  }
  return keychain
}

// The same operations use an explicit, nonoptional keychain reference on both
// paths. Updating or deleting requires the exact item returned by the search.
private func perform(_ request: Request, keychain: SecKeychain) throws {
  let service = "com.supamec.model-provider." + request.scope
  let account = request.account
  let serviceCount = UInt32(service.utf8.count)
  let accountCount = UInt32(account.utf8.count)
  var item: SecKeychainItem?
  var length: UInt32 = 0
  var password: UnsafeMutableRawPointer?
  let status: OSStatus
  if request.op == .get {
    status = SecKeychainFindGenericPassword(keychain, serviceCount, service, accountCount,
                                            account, &length, &password, &item)
  } else {
    status = SecKeychainFindGenericPassword(keychain, serviceCount, service, accountCount,
                                            account, nil, nil, &item)
  }
  defer { if let password { SecKeychainItemFreeContent(nil, password) } }
  if status == errSecItemNotFound {
    guard request.op == .put, let secret = request.secret else { throw Failure.missing }
    let added = secret.withCString {
      SecKeychainAddGenericPassword(keychain, serviceCount, service, accountCount,
                                    account, UInt32(secret.utf8.count), $0, nil)
    }
    guard added == errSecSuccess else { throw Failure.write }
    return
  }
  guard status == errSecSuccess, let item else { throw Failure.lookup }
  switch request.op {
  case .has: return
  case .get:
    guard let password, length > 0 else { throw Failure.lookup }
    try FileHandle.standardOutput.write(contentsOf: Data(bytes: password, count: Int(length)))
  case .put:
    guard let secret = request.secret else { throw Failure.badInput }
    let changed = secret.withCString {
      SecKeychainItemModifyAttributesAndData(item, nil, UInt32(secret.utf8.count), $0)
    }
    guard changed == errSecSuccess else { throw Failure.write }
  case .remove:
    guard SecKeychainItemDelete(item) == errSecSuccess else { throw Failure.remove }
  }
}

private func isPipe(_ fd: Int32) -> Bool {
  var info = stat()
  guard fstat(fd, &info) == 0 else { return false }
  let type = info.st_mode & S_IFMT
  return type == S_IFIFO || type == S_IFSOCK
}

private func handle() throws {
  guard isPipe(STDIN_FILENO), isPipe(STDOUT_FILENO) else { throw Failure.badInput }
  let input = FileHandle.standardInput.readDataToEndOfFile()
  guard input.count <= 65536 else { throw Failure.badInput }
  let request = try JSONDecoder().decode(Request.self, from: input)
  for identifier in [request.account, request.scope] {
    guard identifier.utf8.count == 64, identifier.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
    else { throw Failure.badInput }
  }
  if request.op == .put {
    guard let value = request.secret, !value.isEmpty, value.utf8.count <= 32768, !value.utf8.contains(0) else {
      throw Failure.badInput
    }
  }
  guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { throw Failure.interaction }
  let args = Array(CommandLine.arguments.dropFirst())
  if let temporary = request.temporary {
    guard args == ["--temporary"] else { throw Failure.badInput }
    let keychain = try temporaryKeychain(temporary, create: request.op == .put)
    defer { SecKeychainLock(keychain) }
    try perform(request, keychain: keychain)
  } else {
    let environment = ProcessInfo.processInfo.environment
    guard args == ["--owner"], environment["MEC_NETWORK_DISABLED"] != "1",
          environment["NODE_TEST_CONTEXT"] == nil else { throw Failure.badInput }
    var owned: SecKeychain?
    guard SecKeychainCopyDefault(&owned) == errSecSuccess, let keychain = owned else { throw Failure.open }
    try perform(request, keychain: keychain)
  }
}

do {
  try handle()
} catch let failure as Failure {
  exit(failure.rawValue)
} catch {
  exit(Failure.badInput.rawValue)
}
