#!/usr/bin/env python3
"""
3x3 魔術方塊極速計算器 — 本機高速伺服器
自動注入 COOP / COEP 標頭，啟用瀏覽器 SharedArrayBuffer 多核心零複製加速！
"""
import http.server
import os
import socket
import socketserver
import sys
import threading
import webbrowser


class COOPCOEPHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, format, *args):
        # 精簡終端機輸出
        pass


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return None


def main():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    os.chdir(script_dir)

    socketserver.TCPServer.allow_reuse_address = True
    httpd = None
    port = 8080
    for p in range(8080, 8095):
        try:
            httpd = socketserver.ThreadingTCPServer(("0.0.0.0", p), COOPCOEPHandler)
            port = p
            break
        except OSError:
            continue

    if httpd is None:
        print("錯誤：8080~8094 連接埠皆被佔用，請關閉其他伺服器後重試。")
        sys.exit(1)

    local_url = f"http://localhost:{port}/"
    lan_ip = get_lan_ip()

    print("=" * 60)
    print("  3x3 魔術方塊最短復原計算器 — SharedArrayBuffer 極速伺服器已啟動")
    print("=" * 60)
    print(f"  電腦瀏覽器請開啟（已啟用零複製全核心）： {local_url}")
    if lan_ip:
        print(f"  同 Wi-Fi 手機可開啟：                   http://{lan_ip}:{port}/")
    print("  按 Ctrl + C 即可關閉伺服器。")
    print("=" * 60)

    threading.Timer(0.6, lambda: webbrowser.open(local_url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已關閉伺服器。")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
