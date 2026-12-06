import Foundation
import NaturalLanguage

// Offline on-device neural sentence embedder using Apple NaturalLanguage.framework.
// Protocol: reads newline-delimited JSON objects `{"id": "...", "text": "..."}` from stdin
// and writes `{"id": "...", "dim": 1152, "zh": true, "en": true, "vec": [...]}` to stdout.
// Zero network access. Output is an L2-normalized bilingual vector: [zh_640, en_512].

let zhModel = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese)
let enModel = NLEmbedding.sentenceEmbedding(for: .english)
let zhDim = zhModel?.dimension ?? 0
let enDim = enModel?.dimension ?? 0
let totalDim = zhDim + enDim

func hasHan(_ text: String) -> Bool {
    for scalar in text.unicodeScalars {
        let v = scalar.value
        if (v >= 0x4E00 && v <= 0x9FFF) || (v >= 0x3400 && v <= 0x4DBF) {
            return true
        }
    }
    return false
}

func hasLatin(_ text: String) -> Bool {
    for scalar in text.unicodeScalars {
        let v = scalar.value
        if (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) {
            return true
        }
    }
    return false
}

func l2Normalize(_ raw: [Double]) -> [Double] {
    var sumSq = 0.0
    for x in raw { sumSq += x * x }
    guard sumSq > 0 else { return raw }
    let inv = 1.0 / sqrt(sumSq)
    return raw.map { $0 * inv }
}

func embedText(_ rawText: String) -> [Double] {
    guard totalDim > 0 else { return [] }
    let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
        return Array(repeating: 0.0, count: totalDim)
    }
    // Truncate very long markdown docs cleanly while preserving head + title context.
    let text = trimmed.count > 2400 ? String(trimmed.prefix(2400)) : trimmed
    let containsZh = hasHan(text)
    let containsEn = hasLatin(text)

    var out = Array(repeating: 0.0, count: totalDim)
    var wrote = false

    if let m = zhModel, zhDim > 0, (containsZh || !containsEn) {
        if let vec = m.vector(for: text), vec.count == zhDim {
            let norm = l2Normalize(vec)
            for i in 0..<zhDim { out[i] = norm[i] }
            wrote = true
        }
    }
    if let m = enModel, enDim > 0, (containsEn || !wrote) {
        if let vec = m.vector(for: text), vec.count == enDim {
            let norm = l2Normalize(vec)
            for i in 0..<enDim { out[zhDim + i] = norm[i] }
            wrote = true
        }
    }
    if !wrote {
        return Array(repeating: 0.0, count: totalDim)
    }
    return l2Normalize(out)
}

func emitJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       var line = String(data: data, encoding: .utf8) {
        line.append("\n")
        if let outData = line.data(using: .utf8) {
            FileHandle.standardOutput.write(outData)
        }
    }
}

let args = CommandLine.arguments
if args.contains("--probe") {
    emitJson([
        "ok": totalDim > 0,
        "zhDim": zhDim,
        "enDim": totalDim - zhDim,
        "dim": totalDim,
    ])
    exit(totalDim > 0 ? 0 : 1)
}

if args.contains("--once") {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    let text = String(data: data, encoding: .utf8) ?? ""
    let vec = embedText(text)
    emitJson([
        "ok": totalDim > 0,
        "dim": vec.count,
        "vec": vec,
    ])
    exit(totalDim > 0 ? 0 : 1)
}

// Persistent JSONL daemon mode over stdin/stdout (keeps neural assets warm in memory).
let stdinHandle = FileHandle.standardInput
var buffer = Data()
let newline = UInt8(ascii: "\n")

while true {
    let chunk = stdinHandle.availableData
    if chunk.isEmpty { break }
    buffer.append(chunk)
    while let nlIdx = buffer.firstIndex(of: newline) {
        let lineData = buffer.subdata(in: buffer.startIndex..<nlIdx)
        buffer.removeSubrange(buffer.startIndex...nlIdx)
        guard !lineData.isEmpty,
              let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
              let id = obj["id"] as? String else {
            continue
        }
        let text = obj["text"] as? String ?? ""
        let vec = embedText(text)
        emitJson([
            "id": id,
            "ok": totalDim > 0,
            "dim": vec.count,
            "vec": vec,
        ])
    }
}
