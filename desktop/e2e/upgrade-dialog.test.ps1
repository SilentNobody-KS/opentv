# Use an owned Win32 modal dialog with explicit control IDs and captions.
# The runner's system language must not determine the text in this test.
param([string]$Message, [string]$Caption)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class FixtureWindow {
    // DLGTEMPLATE with no menu, default dialog class, no title and no items.
    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct Template {
        public uint style, extendedStyle;
        public ushort count;
        public short x, y, width, height;
        public ushort menu, windowClass, title;
    }
    private delegate IntPtr DialogProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DialogBoxIndirectParam(IntPtr instance, ref Template template,
        IntPtr parent, DialogProc proc, IntPtr param);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateWindowEx(uint exStyle, string windowClass, string text,
        uint style, int x, int y, int width, int height, IntPtr parent, IntPtr id, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("user32.dll")]
    private static extern bool EndDialog(IntPtr hwnd, IntPtr result);

    public static void Show(IntPtr owner, string message, string caption) {
        const uint WM_INITDIALOG = 0x110, WM_COMMAND = 0x111, GW_OWNER = 4;
        const uint WS_POPUP = 0x80000000, WS_CAPTION = 0xC00000, WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000;
        var template = new Template { style = WS_POPUP | WS_CAPTION | WS_VISIBLE, width = 230, height = 90 };
        var instance = GetModuleHandle(null);
        var target = IntPtr.Zero;
        var result = DialogBoxIndirectParam(instance, ref template, owner, (dialog, msg, wParam, lParam) => {
            if (msg == WM_INITDIALOG) {
                IntPtr Add(string type, string text, int id, int x, int y, int width) =>
                    CreateWindowEx(0, type, text, WS_CHILD | WS_VISIBLE, x, y, width, 28,
                        dialog, (IntPtr)id, instance, IntPtr.Zero);
                Add("Static", message, 20, 10, 10, 300);
                // Reject a name-only lookup of OK. Only the localized button has IDOK.
                Add("Button", "OK", 2, 10, 50, 90);
                target = Add("Button", caption, caption == "Later" ? 101 : 1, 110, 50, 100);
                var actual = new StringBuilder(256);
                GetWindowText(target, actual, actual.Capacity);
                if (GetWindow(dialog, GW_OWNER) != owner || actual.ToString() != caption)
                    EndDialog(dialog, IntPtr.Zero);
                else
                    Console.WriteLine(Environment.ProcessPath);
                return (IntPtr)1;
            }
            if (msg == WM_COMMAND) {
                EndDialog(dialog, lParam == target ? (IntPtr)1 : IntPtr.Zero);
                return (IntPtr)1;
            }
            return IntPtr.Zero;
        }, IntPtr.Zero);
        if (result != (IntPtr)1) throw new Exception("Owned dialog failed or the wrong control was invoked");
    }
}
'@
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = [System.Windows.Forms.Form]::new()
try {
  [Console]::WriteLine('fixture-ready')
  $owner.Show()
  if ($Caption -eq 'TaskDialog') {
    # Exercise the same common-controls TaskDialog that Electron displays.
    $page = [System.Windows.Forms.TaskDialogPage]::new()
    $page.Heading = $Message
    $page.Text = 'Offline update check'
    $ok = [System.Windows.Forms.TaskDialogButton]::OK
    $page.Buttons.Add($ok)
    [Console]::WriteLine([Environment]::ProcessPath)
    $choice = [System.Windows.Forms.TaskDialog]::ShowDialog($owner, $page)
    if ($choice -ne $ok) { throw 'Expected the standard TaskDialog OK button' }
  } else {
    [FixtureWindow]::Show($owner.Handle, $Message, $Caption)
  }
} finally {
  $owner.Dispose()
}
