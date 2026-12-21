// ane-embed: long-lived CoreML embedding runner (CPU + Neural Engine, never GPU).
// stdin : one JSON per line  {"id":N,"ids":[...],"mask":[...]}
// stdout: {"ready":true,"buckets":[128,512]} once, then {"id":N,"vec":[768 floats]} or {"id":N,"error":"..."}
// usage : ane-embed <models-dir>   (expects arctic-embed-m-v1.5-s<N>.mlpackage, N in 128,512)
// build : swiftc -O tools/ane-embed/main.swift -o <out>/ane-embed
import CoreML
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
let dir = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ".")
let buckets = [128, 512]
var models: [Int: MLModel] = [:]

func loadModel(_ n: Int) throws -> MLModel {
    let pkg = dir.appendingPathComponent("arctic-embed-m-v1.5-s\(n).mlpackage")
    let compiled = dir.appendingPathComponent("arctic-embed-m-v1.5-s\(n).mlmodelc")
    let fm = FileManager.default
    if !fm.fileExists(atPath: compiled.path) {
        let tmp = try MLModel.compileModel(at: pkg)
        do { try fm.moveItem(at: tmp, to: compiled) } catch { return try open(tmp) }
    }
    return try open(compiled)
}
func open(_ u: URL) throws -> MLModel {
    let cfg = MLModelConfiguration()
    cfg.computeUnits = .cpuAndNeuralEngine
    return try MLModel(contentsOf: u, configuration: cfg)
}

for n in buckets {
    do { models[n] = try loadModel(n) } catch {
        FileHandle.standardError.write("load s\(n) failed: \(error)\n".data(using: .utf8)!)
    }
}
if models.isEmpty { exit(2) }
print("{\"ready\":true,\"buckets\":\(models.keys.sorted())}")

func out(_ o: [String: Any]) {
    if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) { print(s) }
}

while let line = readLine() {
    guard let d = line.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
          let id = o["id"], let ids = o["ids"] as? [Int], let mask = o["mask"] as? [Int], ids.count == mask.count
    else { out(["id": -1, "error": "bad request"]); continue }
    guard let n = models.keys.sorted().first(where: { $0 >= ids.count }), let model = models[n] else {
        out(["id": id, "error": "no bucket for length \(ids.count)"]); continue
    }
    do {
        let a = try MLMultiArray(shape: [1, NSNumber(value: n)], dataType: .int32)
        let m = try MLMultiArray(shape: [1, NSNumber(value: n)], dataType: .int32)
        for i in 0..<n {
            a[i] = NSNumber(value: i < ids.count ? ids[i] : 0)
            m[i] = NSNumber(value: i < mask.count ? mask[i] : 0)
        }
        let inp = try MLDictionaryFeatureProvider(dictionary: ["input_ids": a, "attention_mask": m])
        let r = try model.prediction(from: inp)
        guard let e = r.featureValue(for: "embedding")?.multiArrayValue else { out(["id": id, "error": "no output"]); continue }
        var v = [Double](); v.reserveCapacity(e.count)
        for i in 0..<e.count { v.append(e[i].doubleValue) }
        out(["id": id, "vec": v])
    } catch { out(["id": id, "error": "\(error)"]) }
}
