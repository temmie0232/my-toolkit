// AdeOverlay — claude-ade を最小化しているあいだ、作業中・確認待ち・未読の会話を Windows の最前面の小窓に出す。
//
// - ADE の窓（Chrome の --app 窓。題名「Claude ADE」か「(N) Claude ADE」）を1秒ごとに探し、最小化か窓が無いときだけ
//   GET /api/overlay を叩く。出すものがあれば小窓を出し、ADE の窓が戻れば隠す
// - 行を押すと POST /api/overlay-open で ADE にその会話を開かせ、ADE の窓を前に出す（窓が無ければ claude-ade open）
// - 設定は %LOCALAPPDATA%\claude-ade-overlay\config.json（install.sh が書く）。server_json（合言葉の入った server.json の
//   Windows 側のパス）・open_args（wsl.exe に渡す引数）・left/bottom（小窓の位置）
//
// .NET Framework 4 の csc.exe（C# 5）でビルドする。文字列補間・?. などの新しい書き方は使えない。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AdeOverlay
{
    static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        // 試験用: --show で ADE の窓の状態にかかわらず出す。--server-json <path> で別の server.json（試験ポート）を見る
        public static bool ForceShow;
        public static string ServerJson;

        [STAThread]
        static void Main(string[] args)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--show") ForceShow = true;
                else if (args[i] == "--server-json" && i + 1 < args.Length) ServerJson = args[++i];
            }
            bool created;
            using (var mutex = new Mutex(true, "Local\\ClaudeAdeOverlay", out created))
            {
                if (!created) return;   // 二重起動しない
                try { SetProcessDPIAware(); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new OverlayForm());
            }
        }
    }

    class Item
    {
        public string Sid, State, Name, Project;
    }

    // ---------------------------------------------------------------- 設定（config.json）

    class Config
    {
        static readonly string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "claude-ade-overlay");
        static readonly string FilePath = Path.Combine(Dir, "config.json");
        public Dictionary<string, object> Data = new Dictionary<string, object>();

        public static Config Load()
        {
            var c = new Config();
            try
            {
                var o = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(FilePath, Encoding.UTF8)) as Dictionary<string, object>;
                if (o != null) c.Data = o;
            }
            catch { }
            return c;
        }

        public string Str(string k)
        {
            object v;
            return Data.TryGetValue(k, out v) && v != null ? v.ToString() : "";
        }

        public int? Int(string k)
        {
            object v;
            if (!Data.TryGetValue(k, out v) || v == null) return null;
            try { return Convert.ToInt32(v); } catch { return null; }
        }

        public void Save()
        {
            try
            {
                Directory.CreateDirectory(Dir);
                var tmp = FilePath + ".tmp";
                File.WriteAllText(tmp, new JavaScriptSerializer().Serialize(Data), new UTF8Encoding(false));
                if (File.Exists(FilePath)) File.Delete(FilePath);
                File.Move(tmp, FilePath);
            }
            catch { }
        }
    }

    // ---------------------------------------------------------------- ADE のサーバー

    class Ade
    {
        readonly Config cfg;
        int port;
        string token = "";
        DateTime loadedAt = DateTime.MinValue;

        public Ade(Config c) { cfg = c; }

        // server.json（port・token）を読む。失敗したときは10秒に1回だけ読み直す（WSL 側のファイルなので毎回は読まない）
        bool LoadToken(bool force)
        {
            if (!force && token != "") return true;
            if (!force && (DateTime.Now - loadedAt).TotalSeconds < 10) return token != "";
            loadedAt = DateTime.Now;
            try
            {
                var path = Program.ServerJson ?? cfg.Str("server_json");
                var o = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                port = Convert.ToInt32(o["port"]);
                token = o["token"].ToString();
                return true;
            }
            catch { token = ""; return false; }
        }

        HttpWebRequest Make(string path, string method)
        {
            var r = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
            r.Method = method;
            r.Proxy = null;          // 社内のプロキシを通さない
            r.Timeout = 3000;
            r.ReadWriteTimeout = 3000;
            r.KeepAlive = false;
            r.Headers.Add("Cookie", "ade_" + port + "=" + token);
            return r;
        }

        string Send(string path, string body)
        {
            for (int attempt = 0; attempt < 2; attempt++)
            {
                if (!LoadToken(attempt > 0)) return null;
                try
                {
                    var r = Make(path, body == null ? "GET" : "POST");
                    if (body != null)
                    {
                        r.ContentType = "application/json";
                        r.Headers.Add("X-ADE", "1");
                        var b = Encoding.UTF8.GetBytes(body);
                        r.ContentLength = b.Length;
                        using (var s = r.GetRequestStream()) s.Write(b, 0, b.Length);
                    }
                    using (var resp = (HttpWebResponse)r.GetResponse())
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                        return sr.ReadToEnd();
                }
                catch (WebException e)
                {
                    var resp = e.Response as HttpWebResponse;
                    if (resp == null || resp.StatusCode != HttpStatusCode.Forbidden) return null;
                    token = "";          // 合言葉が変わった。読み直してもう1回
                }
                catch { return null; }
            }
            return null;
        }

        // null はサーバーに届かなかった
        public List<Item> Overlay()
        {
            var text = Send("/api/overlay", null);
            if (text == null) return null;
            var list = new List<Item>();
            try
            {
                var o = new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
                var items = o["items"] as object[];
                if (items == null) return list;
                foreach (var x in items)
                {
                    var d = x as Dictionary<string, object>;
                    if (d == null) continue;
                    list.Add(new Item
                    {
                        Sid = Get(d, "sid"), State = Get(d, "state"), Name = Get(d, "name"), Project = Get(d, "project")
                    });
                }
            }
            catch { }
            return list;
        }

        public void Open(string sid)
        {
            Send("/api/overlay-open", new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "sid", sid } }));
        }

        static string Get(Dictionary<string, object> d, string k)
        {
            object v;
            return d.TryGetValue(k, out v) && v != null ? v.ToString() : "";
        }
    }

    // ---------------------------------------------------------------- Win32

    static class Win
    {
        public delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("user32.dll")] public static extern bool ReleaseCapture();
        [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

        public const int SW_RESTORE = 9;
        public const int SW_SHOWNOACTIVATE = 4;
        public const int WM_NCLBUTTONDOWN = 0xA1;
        public const int HTCAPTION = 2;
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public const uint SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2, SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40;

        static bool IsAdeTitle(string t)
        {
            if (t == "Claude ADE") return true;
            // (N) Claude ADE
            if (!t.StartsWith("(") || !t.EndsWith(") Claude ADE")) return false;
            var n = t.Substring(1, t.Length - 1 - ") Claude ADE".Length);
            int dummy;
            return n.Length > 0 && int.TryParse(n, out dummy);
        }

        // ADE の窓（見えているもの）を全部返す
        public static List<IntPtr> AdeWindows()
        {
            var found = new List<IntPtr>();
            var title = new StringBuilder(256);
            var cls = new StringBuilder(64);
            EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                if (!IsWindowVisible(h)) return true;
                cls.Length = 0;
                GetClassName(h, cls, cls.Capacity);
                if (cls.ToString() != "Chrome_WidgetWin_1") return true;
                title.Length = 0;
                GetWindowText(h, title, title.Capacity);
                if (IsAdeTitle(title.ToString())) found.Add(h);
                return true;
            }, IntPtr.Zero);
            return found;
        }

        // 最小化を戻して前に出す。小窓を押した直後なので前に出せるはずだが、出せないときのために Alt を空打ちしてから頼む
        public static void Raise(IntPtr h)
        {
            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            if (!SetForegroundWindow(h))
            {
                keybd_event(0x12, 0, 0, UIntPtr.Zero);
                keybd_event(0x12, 0, 2, UIntPtr.Zero);
                SetForegroundWindow(h);
            }
        }
    }

    // ---------------------------------------------------------------- 小窓

    class Palette
    {
        public Color Bg, Border, Line, Text, Muted, Hover, Accent, Green;
        public bool Light;

        // Windows のアプリの色（ライト／ダーク）に合わせる。ADE も OS の設定（prefers-color-scheme）に従っている
        public static Palette Current()
        {
            bool light = true;
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    var v = k == null ? null : k.GetValue("AppsUseLightTheme");
                    if (v is int) light = (int)v != 0;
                }
            }
            catch { }
            var p = new Palette();
            p.Light = light;
            p.Accent = ColorTranslator.FromHtml("#d97757");
            if (light)
            {
                p.Bg = ColorTranslator.FromHtml("#fbfbfc");
                p.Border = ColorTranslator.FromHtml("#e3e3e8");
                p.Line = ColorTranslator.FromHtml("#efeff2");
                p.Text = ColorTranslator.FromHtml("#1f1f22");
                p.Muted = ColorTranslator.FromHtml("#8a8a90");
                p.Hover = ColorTranslator.FromHtml("#f0f0f3");
                p.Green = ColorTranslator.FromHtml("#2f9e44");
            }
            else
            {
                p.Bg = ColorTranslator.FromHtml("#202022");
                p.Border = ColorTranslator.FromHtml("#3a3a3e");
                p.Line = ColorTranslator.FromHtml("#2e2e31");
                p.Text = ColorTranslator.FromHtml("#ececef");
                p.Muted = ColorTranslator.FromHtml("#9a9aa2");
                p.Hover = ColorTranslator.FromHtml("#2c2c30");
                p.Green = ColorTranslator.FromHtml("#3fb950");
            }
            return p;
        }

        // a を t の割合で b に混ぜる（チップの淡い背景・点のにじみに使う）
        public static Color Mix(Color a, Color b, float t)
        {
            return Color.FromArgb((int)(a.R + (b.R - a.R) * t), (int)(a.G + (b.G - a.G) * t), (int)(a.B + (b.B - a.B) * t));
        }

        public Color Of(string state) { return state == "fresh" ? Green : Accent; }
    }

    class OverlayForm : Form
    {
        const int MaxRows = 8;
        const int WidthDip = 320;

        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);

        readonly Config cfg = Config.Load();
        readonly Ade ade;
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        readonly System.Windows.Forms.Timer fade = new System.Windows.Forms.Timer();
        readonly NotifyIcon tray = new NotifyIcon();
        readonly Font font, title, small, chipFont, spark;
        Palette pal = Palette.Current();
        bool dwmRound;             // Windows 11 の角丸が効いた（効かなければ Region で丸める）

        List<Item> items = new List<Item>();
        int tick;
        int fetching;              // 取得中なら 1（2本同時に走らせない）
        bool watching;             // ADE が最小化か窓が無い
        int hover = -1;
        float scale = 1f;
        int headH, rowH, pad, inset, footH;

        public OverlayForm()
        {
            ade = new Ade(cfg);
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            DoubleBuffered = true;
            BackColor = pal.Bg;
            using (var g = CreateGraphics()) scale = g.DpiX / 96f;
            font = new Font("Yu Gothic UI", 9.75f);
            title = new Font("Yu Gothic UI", 9.75f, FontStyle.Bold);
            small = new Font("Yu Gothic UI", 8.25f);
            chipFont = new Font("Yu Gothic UI", 8.25f, FontStyle.Bold);
            spark = new Font("Segoe UI Symbol", 11f);
            headH = S(46);
            rowH = S(38);
            pad = S(16);
            inset = S(8);
            footH = S(8);
            Width = S(WidthDip);
            Height = headH + rowH;
            Opacity = 0;           // 最初は隠しておく（Show しないと Handle ができないので、透明で作ってから隠す）

            tray.Icon = MakeIcon();
            tray.Text = "Claude ADE の小窓";
            var menu = new ContextMenuStrip();
            menu.Items.Add("終了", null, delegate { Quit(); });
            tray.ContextMenuStrip = menu;
            tray.Visible = true;

            timer.Interval = 1000;
            timer.Tick += delegate { OnTick(); };
            timer.Start();
            fade.Interval = 15;
            fade.Tick += delegate
            {
                Opacity = Math.Min(1.0, Opacity + 0.12);
                if (Opacity >= 1.0) fade.Stop();
            };

            MouseMove += OnMove;
            MouseLeave += delegate { if (hover != -1) { hover = -1; Invalidate(); } };
            MouseDown += OnDown;
        }

        int S(float dip) { return (int)Math.Round(dip * scale); }

        // 押してもフォーカスを奪わない・タスクバーにも Alt+Tab にも出さない。影を付ける
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x08000000 /* WS_EX_NOACTIVATE */ | 0x00000080 /* WS_EX_TOOLWINDOW */ | 0x00000008 /* WS_EX_TOPMOST */;
                cp.ClassStyle |= 0x00020000 /* CS_DROPSHADOW */;
                return cp;
            }
        }

        // Windows 11 は DWM に角丸と縁の色を頼む。効かない（Windows 10）なら Region で丸める
        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyFrame();
        }

        void ApplyFrame()
        {
            try
            {
                int round = 2;   // DWMWCP_ROUND
                dwmRound = DwmSetWindowAttribute(Handle, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */, ref round, 4) == 0;
                if (dwmRound) Region = null;   // 作る途中で付けた Region が残ると、そこで切れる
                int border = pal.Border.R | (pal.Border.G << 8) | (pal.Border.B << 16);
                DwmSetWindowAttribute(Handle, 34 /* DWMWA_BORDER_COLOR */, ref border, 4);
            }
            catch { dwmRound = false; }
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (!IsHandleCreated || dwmRound || Width <= 0 || Height <= 0) return;
            using (var path = Rounded(new Rectangle(0, 0, Width, Height), S(10))) Region = new Region(path);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Hide();
        }

        static Icon MakeIcon()
        {
            var bmp = new Bitmap(16, 16);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (var b = new SolidBrush(ColorTranslator.FromHtml("#d97757"))) g.FillEllipse(b, 2, 2, 12, 12);
            }
            return Icon.FromHandle(bmp.GetHicon());
        }

        void Quit()
        {
            tray.Visible = false;
            Application.Exit();
        }

        // ---- 見張り

        void OnTick()
        {
            tick++;
            var wins = Win.AdeWindows();
            bool minimized = wins.Count > 0 && wins.TrueForAll(Win.IsIconic);
            bool was = watching;
            watching = Program.ForceShow || wins.Count == 0 || minimized;
            if (!watching)
            {
                if (Visible) Hide();
                return;
            }
            // 最小化した直後はすぐ取り、あとは2秒ごと
            if ((was && tick % 2 != 0) || Interlocked.CompareExchange(ref fetching, 1, 0) != 0) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                List<Item> got = null;
                try { got = ade.Overlay(); } catch { }
                Interlocked.Exchange(ref fetching, 0);
                try { BeginInvoke((Action)delegate { Apply(got); }); } catch { }
            });
        }

        void Apply(List<Item> got)
        {
            if (got == null) got = new List<Item>();   // サーバーに届かない（ADE が止まっている）なら出さない
            items = got;
            tray.Text = Clip("Claude ADE " + Counts(), 63);
            if (!watching || items.Count == 0)
            {
                if (Visible) Hide();
                return;
            }
            var now = Palette.Current();
            if (now.Light != pal.Light) { pal = now; BackColor = pal.Bg; ApplyFrame(); }
            int rows = Math.Min(items.Count, MaxRows) + (items.Count > MaxRows ? 1 : 0);
            int h = headH + S(6) + rows * rowH + footH;
            Place(h);
            if (!Visible)
            {
                Opacity = 0;
                Show();
                Win.SetWindowPos(Handle, Win.HWND_TOPMOST, 0, 0, 0, 0, Win.SWP_NOMOVE | Win.SWP_NOSIZE | Win.SWP_NOACTIVATE | Win.SWP_SHOWWINDOW);
                fade.Start();      // ふわっと出す
            }
            Invalidate();
        }

        // 位置は左端と下端で覚える（行が増えたら上へ伸びる）。画面の外に出ていたら作業領域の右下に戻す
        void Place(int h)
        {
            var left = cfg.Int("left");
            var bottom = cfg.Int("bottom");
            var wa = Screen.PrimaryScreen.WorkingArea;
            int x = left.HasValue ? left.Value : wa.Right - Width - S(16);
            int b = bottom.HasValue ? bottom.Value : wa.Bottom - S(16);
            var r = new Rectangle(x, b - h, Width, h);
            Screen on = null;
            foreach (var s in Screen.AllScreens) if (s.WorkingArea.IntersectsWith(r)) { on = s; break; }
            if (on == null) r = new Rectangle(wa.Right - Width - S(16), wa.Bottom - S(16) - h, Width, h);
            else
            {
                // 行が増えて上や横にはみ出したら、その画面の作業領域の中へ押し戻す
                var w = on.WorkingArea;
                r.X = Math.Max(w.Left, Math.Min(r.X, w.Right - r.Width));
                r.Y = Math.Max(w.Top, Math.Min(r.Y, w.Bottom - r.Height));
            }
            Bounds = r;
        }

        int Count(string state)
        {
            int n = 0;
            foreach (var it in items) if (it.State == state) n++;
            return n;
        }

        string Counts()
        {
            var parts = new List<string>();
            if (Count("ask") > 0) parts.Add("確認待ち " + Count("ask"));
            if (Count("work") > 0) parts.Add("作業中 " + Count("work"));
            if (Count("fresh") > 0) parts.Add("未読 " + Count("fresh"));
            return string.Join(" · ", parts.ToArray());
        }

        static string Clip(string s, int n) { return s.Length <= n ? s : s.Substring(0, n); }

        // ---- 描く

        static GraphicsPath Rounded(Rectangle r, int radius)
        {
            var p = new GraphicsPath();
            int d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        // 状態の印。作業中は点のまわりに淡いにじみ、確認待ちは輪、未読は緑の点（ADE の一覧と同じ色の決まり）
        void DrawDot(Graphics g, string state, int cx, int cy, bool halo = true)
        {
            float r = 4f * scale;
            var c = pal.Of(state);
            if (state == "work" && halo)
            {
                float h = 7.5f * scale;
                using (var b = new SolidBrush(Color.FromArgb(48, c))) g.FillEllipse(b, cx - h, cy - h, h * 2, h * 2);
                using (var b = new SolidBrush(c)) g.FillEllipse(b, cx - r, cy - r, r * 2, r * 2);
            }
            else if (state == "ask")
            {
                float w = 1.8f * scale;
                using (var pen = new Pen(c, w)) g.DrawEllipse(pen, cx - r + w / 2, cy - r + w / 2, r * 2 - w, r * 2 - w);
            }
            else
            {
                using (var b = new SolidBrush(c)) g.FillEllipse(b, cx - r, cy - r, r * 2, r * 2);
            }
        }

        // 見出しの右の小さなチップ（印＋件数）。右から左へ並べ、次に描く位置（左端）を返す
        int DrawChip(Graphics g, string state, int n, int right, int cy)
        {
            var text = n.ToString();
            int tw = TextRenderer.MeasureText(g, text, chipFont, Size.Empty, TextFormatFlags.NoPadding).Width;
            int h = S(20), w = S(8) + S(10) + S(5) + tw + S(8);
            var rect = new Rectangle(right - w, cy - h / 2, w, h);
            var c = pal.Of(state);
            using (var path = Rounded(rect, h / 2))
            using (var b = new SolidBrush(Palette.Mix(pal.Bg, c, pal.Light ? 0.12f : 0.22f))) g.FillPath(b, path);
            DrawDot(g, state, rect.X + S(8) + S(5), cy, false);   // チップの中はにじみなし
            TextRenderer.DrawText(g, text, chipFont, new Rectangle(rect.X + S(8) + S(10) + S(5), rect.Y, tw + S(2), h),
                                  Palette.Mix(c, pal.Text, 0.35f), TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.NoPadding);
            return rect.X - S(6);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(pal.Bg);
            if (!dwmRound)
                using (var pen = new Pen(pal.Border))
                using (var path = Rounded(new Rectangle(0, 0, Width - 1, Height - 1), S(10))) g.DrawPath(pen, path);

            var flags = TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix;

            // 見出し: ✻ Claude ADE ……… チップ（確認待ち・作業中・未読の件数）
            int sparkW = TextRenderer.MeasureText(g, "✻", spark, Size.Empty, TextFormatFlags.NoPadding).Width;
            TextRenderer.DrawText(g, "✻", spark, new Rectangle(pad, 0, sparkW + S(2), headH), pal.Accent, flags | TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, "Claude ADE", title, new Rectangle(pad + sparkW + S(8), 0, S(140), headH), pal.Text, flags | TextFormatFlags.NoPadding);
            int x = Width - pad + S(4);
            foreach (var st in new[] { "fresh", "work", "ask" })
            {
                int n = Count(st);
                if (n > 0) x = DrawChip(g, st, n, x, headH / 2);
            }
            using (var pen = new Pen(pal.Line)) g.DrawLine(pen, pad, headH - 1, Width - pad, headH - 1);

            // 行
            int y = headH + S(6);
            int shown = Math.Min(items.Count, MaxRows);
            for (int i = 0; i < shown; i++)
            {
                var it = items[i];
                if (i == hover)
                    using (var path = Rounded(new Rectangle(inset, y + S(2), Width - inset * 2, rowH - S(4)), S(8)))
                    using (var b = new SolidBrush(pal.Hover)) g.FillPath(b, path);
                DrawDot(g, it.State, pad + S(5), y + rowH / 2);
                int textX = pad + S(20);
                int projW = string.IsNullOrEmpty(it.Project) ? 0 : Math.Min(TextRenderer.MeasureText(g, it.Project, small).Width, S(110));
                var nameRect = new Rectangle(textX, y, Width - textX - pad - projW - (projW > 0 ? S(8) : 0), rowH);
                TextRenderer.DrawText(g, it.Name, font, nameRect, pal.Text, flags | TextFormatFlags.Left | TextFormatFlags.EndEllipsis);
                if (projW > 0)
                    TextRenderer.DrawText(g, it.Project, small, new Rectangle(Width - pad - projW, y, projW, rowH), pal.Muted, flags | TextFormatFlags.Right | TextFormatFlags.EndEllipsis);
                y += rowH;
            }
            if (items.Count > MaxRows)
                TextRenderer.DrawText(g, "ほか " + (items.Count - MaxRows) + " 件", small, new Rectangle(pad + S(20), y, Width - pad * 2, rowH), pal.Muted, flags | TextFormatFlags.Left);
        }

        // ---- 操作

        int RowAt(Point p)
        {
            int top = headH + S(6);
            if (p.Y < top) return -1;
            int i = (p.Y - top) / rowH;
            return i < Math.Min(items.Count, MaxRows) ? i : -1;
        }

        void OnMove(object sender, MouseEventArgs e)
        {
            int i = RowAt(e.Location);
            Cursor = i >= 0 ? Cursors.Hand : (e.Y < headH ? Cursors.SizeAll : Cursors.Default);
            if (i != hover) { hover = i; Invalidate(); }
        }

        void OnDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            if (e.Y < headH)
            {
                // 見出しをつかんで動かす。離したら位置を覚える（左端と下端）
                Win.ReleaseCapture();
                Win.SendMessage(Handle, Win.WM_NCLBUTTONDOWN, new IntPtr(Win.HTCAPTION), IntPtr.Zero);
                cfg.Data["left"] = Left;
                cfg.Data["bottom"] = Bottom;
                cfg.Save();
                return;
            }
            int i = RowAt(e.Location);
            if (i < 0) return;
            OpenItem(items[i].Sid);
        }

        void OpenItem(string sid)
        {
            var wins = Win.AdeWindows();
            if (wins.Count > 0) Win.Raise(wins[0]);
            else StartAde();
            Hide();
            ThreadPool.QueueUserWorkItem(delegate { try { ade.Open(sid); } catch { } });
        }

        // ADE の窓が無いときは WSL の claude-ade open で開き直す（引数は install.sh が config.json に書く）
        void StartAde()
        {
            var args = cfg.Str("open_args");
            if (args == "") return;
            try
            {
                var psi = new ProcessStartInfo("wsl.exe", args);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
            }
            catch { }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            tray.Visible = false;
            base.OnFormClosing(e);
        }
    }
}
