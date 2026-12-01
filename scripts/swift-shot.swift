// swift-shot.swift — headless WKWebView screenshot: loads a URL, waits for
// navigation to finish + settle, renders the web page to a PNG file. Never shows
// a window (NSApplicationActivationPolicyProhibited); safe inside a VM or on the host.
import Cocoa
import WebKit

guard CommandLine.arguments.count >= 4 else {
    FileHandle.standardError.write("usage: swift-shot <url> <out.png> [width] [height]\n".data(using: .utf8)!)
    exit(2)
}
guard let url = URL(string: CommandLine.arguments[1]) else {
    FileHandle.standardError.write("invalid url\n".data(using: .utf8)!)
    exit(2)
}
let outPath = CommandLine.arguments[2]
let width = CommandLine.arguments.count > 3 ? Int(CommandLine.arguments[3]) ?? 1920 : 1920
let height = CommandLine.arguments.count > 4 ? Int(CommandLine.arguments[4]) ?? 1080 : 1080

// NSApp is nil until the shared application object is created; touch it first.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let config = WKWebViewConfiguration()
let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
webView.setValue(false, forKey: "drawsBackground") // transparent bg; the page paints its own dark theme

var done = false
var capturing = false

class NavDelegate: NSObject, WKNavigationDelegate {
    var loaded = false
    var failed = false
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded = true }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        FileHandle.standardError.write("load failed: \(error.localizedDescription)\n".data(using: .utf8)!)
        loaded = true
        failed = true
    }
}
let delegate = NavDelegate()
webView.navigationDelegate = delegate

func writePng(_ image: NSImage?) -> Bool {
    guard let image = image,
          let tiff = image.tiffRepresentation,
          let bitmap = NSBitmapImageRep(data: tiff),
          let png = bitmap.representation(using: .png, properties: [:]) else {
        FileHandle.standardError.write("png conversion failed\n".data(using: .utf8)!)
        return false
    }
    try? png.write(to: URL(fileURLWithPath: outPath))
    print("wrote \(outPath)")
    return true
}

func capture() {
    webView.takeSnapshot(with: nil) { image, error in
        if let error = error { FileHandle.standardError.write("snapshot failed: \(error.localizedDescription)\n".data(using: .utf8)!); exit(1) }
        guard writePng(image) else { exit(1) }
        done = true
    }
}

webView.load(URLRequest(url: url))

// the flow page polls every 3 s and lays out synchronously after fetch;
// settle past one poll cycle so the graph is drawn before capture.
// Pump the main runloop in small slices — never block it on a semaphore.
let start = Date()
let loadDeadline = start.addingTimeInterval(30)
let settleAfter = 2.5
var captureDeadline = Date()

while !done && !delegate.failed {
    RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    if capturing {
        if Date() > captureDeadline {
            FileHandle.standardError.write("capture timed out\n".data(using: .utf8)!)
            exit(1)
        }
        continue
    }
    if delegate.loaded && Date() >= start.addingTimeInterval(settleAfter) {
        capturing = true
        captureDeadline = Date().addingTimeInterval(10)
        capture()
        continue
    }
    if Date() > loadDeadline {
        FileHandle.standardError.write("load timed out\n".data(using: .utf8)!)
        exit(1)
    }
}
