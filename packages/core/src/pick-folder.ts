// 弹出 Windows 的「选择文件夹」窗口（和资源管理器一样的那种）。
import type { Sys } from "./sys.ts";

/**
 * PowerShell 自带的只有旧式的树形窗口，新式窗口要直接调用系统接口。接口里没用到的方法也要按顺序占位。
 * 用一个置顶的空窗口当它的上级：否则可能被终端挡住；不用终端窗口当上级，中途退出时终端会一直点不动
 */
export const PICK_FOLDER_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "if (-not [Environment]::UserInteractive) { exit 1 }",
  "Add-Type -AssemblyName System.Windows.Forms",
  `Add-Type -TypeDefinition '
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellItem { void A(); void B(); void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name); }
[ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileDialog {
  [PreserveSig] int Show(IntPtr owner);
  void A(); void B(); void C(); void D(); void E();
  void SetOptions(uint options);
  void F(); void G();
  void SetFolder(IShellItem folder);
  void H(); void I(); void J(); void K();
  void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
  void L(); void M();
  void GetResult(out IShellItem item);
}
[ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] public class FileOpenDialog { }
public static class FolderPicker {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr context, [MarshalAs(UnmanagedType.LPStruct)] Guid id, out IShellItem item);
  public static string Pick(IntPtr owner, string title, string start) {
    var dialog = (IFileDialog)new FileOpenDialog();
    dialog.SetOptions(0x20 | 0x40);
    dialog.SetTitle(title);
    IShellItem item;
    try { SHCreateItemFromParsingName(start, IntPtr.Zero, typeof(IShellItem).GUID, out item); dialog.SetFolder(item); } catch (Exception) { }
    int result = dialog.Show(owner);
    if (result == unchecked((int)0x800704C7)) return "";
    Marshal.ThrowExceptionForHR(result);
    dialog.GetResult(out item);
    string path;
    item.GetDisplayName(0x80058000, out path);
    return path;
  }
}'`,
  "$form = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
  "[FolderPicker]::Pick($form.Handle, $env:KITPORT_PICK_TITLE, $env:KITPORT_PICK_START)",
].join("\n");

/** 返回选好的文件夹；取消时为空字符串；窗口弹不出来时（如远程命令行）为 undefined */
export async function pickFolder(sys: Sys, title: string, start: string): Promise<string | undefined> {
  if (sys.platform !== "windows" || sys.env("SSH_CONNECTION")) return undefined;
  const env = { KITPORT_PICK_TITLE: title, KITPORT_PICK_START: start };
  const res = await sys.exec("powershell", ["-NoProfile", "-STA", "-Command", PICK_FOLDER_PS], { env });
  return res.exitCode === 0 ? res.stdout.replace(/^\uFEFF/, "").trim() : undefined;
}
