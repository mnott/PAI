// swift-shot.swift — headless WKWebView screenshot: loads a URL, waits for
// network idle + settle, renders the web page to a PNG file. Never shows a
// window (NSApplicationActivationPolicyProhibited); safe inside a VM or on the host.
import Cocoa
import WebKit

guard CommandLine.arguments.count >= 4 else {
    FileHandle.standardError.write("usage: swift-shot <url> <out.png> [width] [height]\n".data(using: .utf8)!)
    exit(2)
}
let url = URL(fileURLWithPath: CommandLine.arguments[1])
let outPath = CommandLine.arguments[2]
let width = CommandLine.arguments.count > 3 ? Int(CommandLine.arguments[3]) ?? 1920 : 1920
let height = CommandLine.arguments.count > 4 ? Int(CommandLine.arguments[4]) ?? 1080 : 1080

NSApp.setActivationPolicy(.prohibited)

let config = WKWebViewConfiguration()
let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
webView.setValue(false, forKey: "drawsBackground") // transparent bg; the page paints its own dark theme

let done = DispatchSemaphore(value: 0)
let loadDone = DispatchSemaphore(value: 0)

class NavDelegate: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loadDone.signal() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        FileHandle.standardError.write("load failed: \(error.localizedDescription)\n".data(using: .utf8)!)
        loadDone.signal()
        done.signal()
    }
}
let delegate = NavDelegate()
webView.navigationDelegate = delegate

DispatchQueue.global().async {
    webView.loadURL(url)
    _ = loadDone.wait(timeout: .now() + 30)
    // the flow page polls every 3 s and lays out synchronously after fetch;
    // settle past one poll cycle so the graph is drawn before capture
    Thread.sleep(forTimeInterval: 2.5)
    let snap = webView.takeSnapshot(with: nil) { image, error in
        if let error = error { FileHandle.standardError.write("snapshot failed: \(error.localizedDescription)\n".data(using: .utf8)!); exit(1) }
        guard let image = image else { exit(1) }
        guard let png = image.pngData() else { exit(1) }
        try? png.write(to: URL(fileURLWithPath: outPath))
        print("wrote \(outPath)")
        done.signal()
    }
    _ = snap
}

RunLoop.main.run(until: done)
