// Password helper of Habitab (macOS): the only program that may read the key
// Google Chrome keeps its saved passwords with ("Chrome Safe Storage" in the
// login keychain). Habitab reads the usernames and the encrypted passwords
// from Chrome's databases itself; this helper turns one encrypted password
// into text when the user picks it. The key never leaves this process.
//
// Before it reads the key, the helper makes sure that
//   1. its parent is Habitab: signed by the same team as the helper, with an
//      intact bundle on disk (a changed app.js fails), not Habitab's binary
//      run as plain Node (ELECTRON_RUN_AS_NODE), and not run with the test
//      control (HABITAB_TEST_CONTROL, it takes commands on stdin);
//   2. the user confirms with Touch ID (or the Mac's password).
// An agent that starts this helper from a shell fails at 1, or at the latest
// at 2. The key stays in memory until "lock" (screen locked, Mac asleep) or
// until Habitab ends (stdin closes).
//
// Requests (one JSON object per line on stdin, answers on stdout):
//   {"type":"unlock","id":1,"reason":"…"}  → {"type":"unlock","id":1,"ok":true} or {"ok":false,"error":"…","message":"…"}
//   {"type":"decrypt","id":2,"value":"<base64 of password_value>"}  → {"type":"decrypt","id":2,"text":"…"} or {"error":…}
//   {"type":"lock"}                        forgets the key
// Errors: "caller" (not Habitab), "cancelled" (the user cancelled Touch ID),
// "auth" (Touch ID failed or is not possible), "keychain" (no key or access
// denied), "locked" (decrypt without unlock), "format" (unknown data).
//
// `passwords-helper --decrypt-with <keychain password>` decrypts the base64
// values on stdin, one per line (tests; without the real key it is of no use).
import CommonCrypto
import Foundation
import LocalAuthentication
import Security

// MARK: Output

func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object), var line = String(data: data, encoding: .utf8) else { return }
  line += "\n"
  FileHandle.standardOutput.write(line.data(using: .utf8)!)
}

// MARK: Chrome's encryption (macOS): AES-128-CBC, key from PBKDF2-SHA1

/** The AES key from the keychain password of "Chrome Safe Storage". */
func deriveKey(_ password: Data) -> Data? {
  var key = Data(count: kCCKeySizeAES128)
  let salt = Array("saltysalt".utf8)
  let status = key.withUnsafeMutableBytes { k in
    password.withUnsafeBytes { p in
      CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), p.baseAddress!.assumingMemoryBound(to: CChar.self), password.count,
                           salt, salt.count, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1), 1003,
                           k.baseAddress!.assumingMemoryBound(to: UInt8.self), kCCKeySizeAES128)
    }
  }
  return status == kCCSuccess ? key : nil
}

/** A password_value of Chrome ("v10" + AES-CBC with an IV of 16 spaces) as text. */
func decrypt(_ value: Data, key: Data) -> String? {
  guard value.count > 3, value.prefix(3) == Data("v10".utf8) else { return nil }
  let cipher = value.dropFirst(3)
  let iv = [UInt8](repeating: 0x20, count: kCCBlockSizeAES128)
  var out = Data(count: cipher.count + kCCBlockSizeAES128)
  var moved = 0
  let outCount = out.count
  let status = out.withUnsafeMutableBytes { o in
    cipher.withUnsafeBytes { c in
      key.withUnsafeBytes { k in
        CCCrypt(CCOperation(kCCDecrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                k.baseAddress, key.count, iv, c.baseAddress, cipher.count, o.baseAddress, outCount, &moved)
      }
    }
  }
  guard status == kCCSuccess else { return nil }
  return String(data: out.prefix(moved), encoding: .utf8)
}

// MARK: Test mode

if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--decrypt-with" {
  guard let key = deriveKey(Data(CommandLine.arguments[2].utf8)) else { exit(1) }
  while let line = readLine() {
    let text = Data(base64Encoded: line.trimmingCharacters(in: .whitespaces)).flatMap { decrypt($0, key: key) }
    print(text ?? "<error>")
  }
  exit(0)
}

// MARK: Caller check

/** The team that signed this helper (nil: ad-hoc or unsigned, then nothing is trusted). */
func ownTeam() -> String? {
  var me: SecCode?
  guard SecCodeCopySelf([], &me) == errSecSuccess, let me else { return nil }
  var st: SecStaticCode?
  guard SecCodeCopyStaticCode(me, [], &st) == errSecSuccess, let st else { return nil }
  var info: CFDictionary?
  guard SecCodeCopySigningInformation(st, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
        let dict = info as? [String: Any] else { return nil }
  return dict[kSecCodeInfoTeamIdentifier as String] as? String
}

/** Arguments and environment of a process of this user (KERN_PROCARGS2). */
func processEnvironment(_ pid: pid_t) -> [String]? {
  var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 0 else { return nil }
  var buf = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0, size > 4 else { return nil }
  // argc, the executable path, padding, argv[argc], then the environment; all NUL-terminated.
  let argc = buf.withUnsafeBytes { $0.load(as: Int32.self) }
  var i = 4
  while i < size && buf[i] != 0 { i += 1 }
  while i < size && buf[i] == 0 { i += 1 }
  var strings: [String] = []
  var start = i
  while i < size {
    if buf[i] == 0 {
      if i > start { strings.append(String(decoding: buf[start..<i], as: UTF8.self)) }
      start = i + 1
    }
    i += 1
  }
  return Array(strings.dropFirst(Int(argc)))
}

/**
 * The first part of the check: the parent is Habitab as signed by our team
 * (its running code), and not Habitab's binary run as plain Node. Returns
 * the parent's code on disk and the requirement for the slow part, or why not.
 */
func checkCaller() -> (bundle: SecStaticCode?, requirement: SecRequirement?, error: String?) {
  guard let team = ownTeam() else { return (nil, nil, "the password helper is not signed by a team") }
  let parent = getppid()
  guard parent > 1 else { return (nil, nil, "no parent process") }
  var code: SecCode?
  guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: parent] as CFDictionary, [], &code) == errSecSuccess, let code else {
    return (nil, nil, "the parent process has no code signature")
  }
  var requirement: SecRequirement?
  let text = "anchor apple generic and certificate leaf[subject.OU] = \"\(team)\""
  guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess, let requirement else { return (nil, nil, "bad requirement") }
  guard SecCodeCheckValidity(code, [], requirement) == errSecSuccess else { return (nil, nil, "the parent process is not signed by team \(team)") }
  guard let env = processEnvironment(parent) else { return (nil, nil, "the parent's environment is not readable") }
  if env.contains(where: { $0.hasPrefix("ELECTRON_RUN_AS_NODE=") && $0 != "ELECTRON_RUN_AS_NODE=" }) { return (nil, nil, "the parent runs as plain Node") }
  // The test control takes commands on stdin, also clicks in the autofill list.
  if env.contains("HABITAB_TEST_CONTROL=1") { return (nil, nil, "the parent runs with the test control") }
  var bundle: SecStaticCode?
  guard SecCodeCopyStaticCode(code, [], &bundle) == errSecSuccess, let bundle else { return (nil, nil, "the parent's bundle is missing") }
  return (bundle, requirement, nil)
}

/** The second part (about 0.2 s): the parent's bundle on disk, with all nested code and resources, is as signed (a changed app.js fails). */
func checkBundle(_ bundle: SecStaticCode, _ requirement: SecRequirement) -> String? {
  let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate)
  let status = SecStaticCodeCheckValidity(bundle, flags, requirement)
  return status == errSecSuccess ? nil : "the parent's bundle was changed after signing (\(status))"
}

// MARK: Unlock

var key: Data?

func authenticate(reason: String) -> (ok: Bool, error: String?, message: String?) {
  let context = LAContext()
  var error: NSError?
  // Touch ID, or the Mac's password where there is no sensor (e.g. a closed MacBook).
  guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
    return (false, "auth", error?.localizedDescription ?? "Authentication is not possible")
  }
  let done = DispatchSemaphore(value: 0)
  var result: (Bool, String?, String?) = (false, "auth", nil)
  context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, err in
    if ok { result = (true, nil, nil) }
    else {
      let code = (err as? LAError)?.code
      let cancelled = code == .userCancel || code == .appCancel || code == .systemCancel
      result = (false, cancelled ? "cancelled" : "auth", err?.localizedDescription)
    }
    done.signal()
  }
  done.wait()
  return result
}

func readChromeKey() -> (Data?, String?) {
  let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "Chrome Safe Storage",
    kSecAttrAccount as String: "Chrome",
    kSecReturnData as String: true,
    kSecMatchLimit as String: kSecMatchLimitOne,
  ]
  var item: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &item)
  guard status == errSecSuccess, let data = item as? Data else {
    let message = SecCopyErrorMessageString(status, nil) as String? ?? "keychain error \(status)"
    return (nil, status == errSecItemNotFound ? "Google Chrome has no key in the keychain" : message)
  }
  return (deriveKey(data), nil)
}

func unlock(id: Int, reason: String) {
  if key != nil { emit(["type": "unlock", "id": id, "ok": true]); return }
  // A caller that is not Habitab, or a changed Habitab, does not even get the dialog.
  let caller = checkCaller()
  guard let bundle = caller.bundle, let requirement = caller.requirement else {
    emit(["type": "unlock", "id": id, "ok": false, "error": "caller", "message": caller.error ?? "not allowed"])
    return
  }
  if let bundleError = checkBundle(bundle, requirement) {
    emit(["type": "unlock", "id": id, "ok": false, "error": "caller", "message": bundleError])
    return
  }
  let auth = authenticate(reason: reason)
  guard auth.ok else {
    emit(["type": "unlock", "id": id, "ok": false, "error": auth.error ?? "auth", "message": auth.message ?? ""])
    return
  }
  let (k, message) = readChromeKey()
  guard let k else {
    emit(["type": "unlock", "id": id, "ok": false, "error": "keychain", "message": message ?? ""])
    return
  }
  key = k
  emit(["type": "unlock", "id": id, "ok": true])
}

// MARK: Main loop

while let line = readLine() {
  guard let data = line.data(using: .utf8),
        let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let type = msg["type"] as? String else { continue }
  let id = msg["id"] as? Int ?? 0
  switch type {
  case "unlock":
    unlock(id: id, reason: msg["reason"] as? String ?? "use passwords saved in Google Chrome")
  case "decrypt":
    guard let key else { emit(["type": "decrypt", "id": id, "error": "locked"]); break }
    guard let b64 = msg["value"] as? String, let value = Data(base64Encoded: b64), let text = decrypt(value, key: key) else {
      emit(["type": "decrypt", "id": id, "error": "format"]); break
    }
    emit(["type": "decrypt", "id": id, "text": text])
  case "lock":
    key = nil
  default:
    break
  }
}
