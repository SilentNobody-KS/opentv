param([int]$AppPid, [string]$Executable, [string]$Message, [string]$Button)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$app = Get-Process -Id $AppPid
if ($app.Path -ne $Executable) { throw 'Unexpected upgrade process' }
# Owned TaskDialogs can appear below the BrowserWindow in UIA. Enumerate
# top-level HWNDs so the renderer's own Later button is never searched.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class UpgradeWindows {
    private delegate bool Visit(IntPtr hwnd, IntPtr state);
    [DllImport("user32.dll")]
    private static extern bool EnumWindows(Visit visit, IntPtr state);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int capacity);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr state);
    [DllImport("user32.dll")]
    private static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern int GetDlgCtrlID(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam,
        StringBuilder text, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    // Some UIA providers expose Win32 buttons as generic panes with no ID.
    // Only use HWNDs inside the dialog whose expected message UIA already found.
    public static bool ClickNativeButton(IntPtr dialog, uint appPid, string button) {
        bool clicked = false;
        EnumChildWindows(dialog, (child, state) => {
            GetWindowThreadProcessId(child, out uint pid);
            if (pid != appPid || !IsWindowVisible(child) || !IsWindowEnabled(child)) return true;
            var name = new StringBuilder(256);
            GetClassName(child, name, name.Capacity);
            if (name.ToString() != "Button") return true;
            const uint WM_GETTEXT = 0x000D, BM_CLICK = 0x00F5, SMTO_ABORTIFHUNG = 2;
            var caption = new StringBuilder(256);
            bool match = button == "OK" ? GetDlgCtrlID(child) == 1 :
                SendMessageTimeout(child, WM_GETTEXT, (IntPtr)caption.Capacity, caption,
                    SMTO_ABORTIFHUNG, 1000, out _) != IntPtr.Zero && caption.ToString() == button;
            if (match && IsDialog(dialog, appPid))
                clicked = PostMessage(child, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
            return !clicked;
        }, IntPtr.Zero);
        return clicked;
    }

    public static bool ClickTaskDialogOk(IntPtr dialog, uint appPid) {
        const uint TDM_CLICK_BUTTON = 0x0400 + 102;
        const int IDOK = 1;
        return IsDialog(dialog, appPid) && PostMessage(dialog, TDM_CLICK_BUTTON, (IntPtr)IDOK, IntPtr.Zero);
    }

    public static bool IsDialog(IntPtr hwnd, uint appPid) {
        GetWindowThreadProcessId(hwnd, out uint pid);
        if (pid != appPid || !IsWindowVisible(hwnd)) return false;
        var name = new StringBuilder(256);
        return GetClassName(hwnd, name, name.Capacity) > 0 && name.ToString() == "#32770";
    }

    public static List<IntPtr> Dialogs(uint appPid) {
        var handles = new List<IntPtr>();
        EnumWindows((hwnd, state) => {
            if (IsDialog(hwnd, appPid)) handles.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return handles;
    }
}
'@
$scope = [System.Windows.Automation.TreeScope]
$element = [System.Windows.Automation.AutomationElement]
$property = [System.Windows.Automation.PropertyCondition]
$label = $property::new($element::NameProperty, $Message)
$action = [System.Windows.Automation.AndCondition]::new(
  # Windows localizes standard OK (IDOK). Electron supplies the custom labels.
  $(if ($Button -eq 'OK') {
    $property::new($element::AutomationIdProperty, '1')
  } else {
    $property::new($element::NameProperty, $Button)
  }),
  $property::new($element::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button),
  $property::new($element::IsEnabledProperty, $true))
# DirectUI exposes TaskDialog's standard OK as a pane with HWND control ID 0.
$taskOk = [System.Windows.Automation.AndCondition]::new(
  $property::new($element::AutomationIdProperty, 'CommandButton_1'),
  $property::new($element::ClassNameProperty, 'CCPushButton'),
  $property::new($element::IsEnabledProperty, $true))
while (!$app.HasExited) {
  try {
    foreach ($handle in [UpgradeWindows]::Dialogs($AppPid)) {
      $window = $element::FromHandle($handle)
      # UIA providers can substitute their own class name. Check the HWND
      # again immediately before invoking to handle dialog replacement.
      $text = $window.FindFirst($scope::Descendants, $label)
      if (!$text) { continue }
      $target = $window.FindFirst($scope::Descendants, $action)
      if (!$target) {
        if ($Button -eq 'OK' -and $window.FindFirst($scope::Descendants, $taskOk) -and
            [UpgradeWindows]::ClickTaskDialogOk($handle, $AppPid)) { return }
        if ([UpgradeWindows]::ClickNativeButton($handle, $AppPid, $Button)) { return }
        continue
      }
      if (![UpgradeWindows]::IsDialog($handle, $AppPid)) { continue }
      $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      return
    }
  } catch [System.Windows.Automation.ElementNotAvailableException], [System.Windows.Automation.ElementNotEnabledException] {
    # The dialog may have been replaced between discovery and Invoke.
  }
  Start-Sleep -Milliseconds 250
}
throw 'Upgrade process exited before the expected native dialog action'
