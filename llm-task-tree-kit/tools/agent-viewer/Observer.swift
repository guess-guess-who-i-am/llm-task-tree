import AppKit
import WebKit

final class ObserverApp: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var process: Process?
    var panel: NSPanel!
    var web: WKWebView!
    func applicationDidFinishLaunching(_ notification: Notification) {
        let resources = Bundle.main.resourceURL!
        let config = try! JSONSerialization.jsonObject(with: Data(contentsOf: resources.appendingPathComponent("config.json"))) as! [String:Any]
        let task = Process(), pipe = Pipe()
        task.executableURL = URL(fileURLWithPath: config["node"] as! String)
        task.arguments = [resources.appendingPathComponent("observer.mjs").path] + (config["roots"] as! [String]).flatMap { ["--root", $0] }
        task.standardOutput = pipe
        task.standardError = FileHandle.standardError
        process = task
        panel = NSPanel(contentRect: NSRect(x:0,y:0,width:620,height:470),styleMask:[.titled,.closable,.resizable,.nonactivatingPanel],backing:.buffered,defer:false)
        panel.title = "Agent 视频观察窗"
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.minSize = NSSize(width:380,height:280)
        panel.collectionBehavior = [.canJoinAllSpaces,.fullScreenAuxiliary]
        let webConfig = WKWebViewConfiguration()
        webConfig.mediaTypesRequiringUserActionForPlayback = []
        web = WKWebView(frame:panel.contentView!.bounds, configuration:webConfig)
        web.autoresizingMask = [.width,.height]
        web.navigationDelegate = self
        panel.contentView!.addSubview(web)
        if let frame = NSScreen.main?.visibleFrame { panel.setFrameOrigin(NSPoint(x:frame.maxX-640,y:frame.minY+30)) }
        web.loadHTMLString("<body style='background:#161a20;color:#eef1f6;font:14px -apple-system;padding:24px'>正在连接视频…</body>",baseURL:nil)
        panel.orderFrontRegardless()
        var received = Data()
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil; return }
            received.append(bytes)
            guard let line = String(data:received,encoding:.utf8)?.split(separator:"\n").first,
                  line.hasPrefix("http://127.0.0.1:"),let url=URL(string:String(line)) else { return }
            handle.readabilityHandler=nil
            DispatchQueue.main.async { self?.web.load(URLRequest(url:url)) }
        }
        task.terminationHandler = { [weak self] p in
            DispatchQueue.main.async { self?.panel?.title = "Agent 视频观察窗 · 读取服务已结束" }
        }
        do { try task.run() } catch {
            web.loadHTMLString("<body style='font:14px -apple-system;padding:24px'>无法启动画面读取服务，请重新打开观察窗。</body>",baseURL:nil)
        }
        NotificationCenter.default.addObserver(self,selector:#selector(closeApp),name:NSWindow.willCloseNotification,object:panel)
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void) {
        let url=navigationAction.request.url
        decisionHandler(url?.host=="127.0.0.1" || url?.scheme=="about" ? .allow : .cancel)
    }
    @objc func closeApp(){ NSApp.terminate(nil) }
    func applicationWillTerminate(_ notification:Notification){ if process?.isRunning == true { process?.terminate() } }
}
let app=NSApplication.shared
let delegate=ObserverApp()
app.setActivationPolicy(.accessory)
app.delegate=delegate
app.run()
