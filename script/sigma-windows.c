// Private desktop adapter. Only opaque enrollment IDs cross the command line.
#define WIN32_LEAN_AND_MEAN
#define UNICODE
#define _UNICODE
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <wincred.h>
#include <tlhelp32.h>
#include <aclapi.h>
#include <userenv.h>
#include <stdio.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <wchar.h>

static PSID user(HANDLE process, BYTE *buffer) {
  HANDLE token;
  DWORD size;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return NULL;
  BOOL ok = GetTokenInformation(token, TokenUser, buffer, sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE, &size);
  CloseHandle(token);
  return ok ? ((TOKEN_USER *)buffer)->User.Sid : NULL;
}

// Create with a protected inheritable DACL. Never take ownership of an existing directory.
static int profile(const wchar_t *path, PSID sid) {
  EXPLICIT_ACCESSW rule = {0};
  rule.grfAccessPermissions = FILE_ALL_ACCESS;
  rule.grfAccessMode = SET_ACCESS;
  rule.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
  BuildTrusteeWithSidW(&rule.Trustee, sid);
  PACL acl;
  SECURITY_DESCRIPTOR descriptor;
  if (SetEntriesInAclW(1, &rule, NULL, &acl) ||
      !InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorOwner(&descriptor, sid, FALSE) ||
      !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE) ||
      !SetSecurityDescriptorControl(&descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) return 1;
  SECURITY_ATTRIBUTES attributes = {sizeof(attributes), &descriptor, FALSE};
  if (!CreateDirectoryW(path, &attributes) && GetLastError() != ERROR_ALREADY_EXISTS) return 1;
  DWORD flags = GetFileAttributesW(path);
  if (!(flags & FILE_ATTRIBUTE_DIRECTORY) || (flags & FILE_ATTRIBUTE_REPARSE_POINT)) return 1;
  PSID owner;
  PSECURITY_DESCRIPTOR actual;
  if (GetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                            &owner, NULL, &acl, NULL, &actual) || !EqualSid(sid, owner) || !acl || acl->AceCount != 1) return 1;
  SECURITY_DESCRIPTOR_CONTROL control;
  DWORD revision;
  if (!GetSecurityDescriptorControl(actual, &control, &revision) || !(control & SE_DACL_PROTECTED)) return 1;
  ACCESS_ALLOWED_ACE *ace;
  if (!GetAce(acl, 0, (void **)&ace) || ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE ||
      (ace->Header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) != (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) ||
      !(ace->Mask & FILE_ADD_FILE) || !EqualSid(sid, &ace->SidStart)) return 1;
  return 0;
}

static int credential(const wchar_t *action, const wchar_t *id) {
  wchar_t target[96];
  if (wcslen(id) != 36 || wcsspn(id, L"0123456789abcdef-") != 36) return 1;
  swprintf_s(target, 96, L"SigmaAgents/%ls", id);
  DWORD count;
  if (!wcscmp(action, L"delete"))
    return !CredDeleteW(target, CRED_TYPE_GENERIC, 0) && GetLastError() != ERROR_NOT_FOUND;
  if (!wcscmp(action, L"read")) {
    PCREDENTIALW item;
    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, &item)) return 1;
    BOOL ok = WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), item->CredentialBlob, item->CredentialBlobSize, &count, NULL)
              && count == item->CredentialBlobSize;
    CredFree(item);
    return !ok;
  }
  if (wcscmp(action, L"add")) return 1;
  BYTE data[CRED_MAX_CREDENTIAL_BLOB_SIZE + 1];
  DWORD length = 0;
  while (length < sizeof(data)) {
    if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), data + length, sizeof(data) - length, &count, NULL)) {
      if (GetLastError() != ERROR_BROKEN_PIPE) return 1;
      break;
    }
    if (!count) break;
    length += count;
  }
  if (!length || length == sizeof(data)) return 1;
  CREDENTIALW item = {0};
  item.Type = CRED_TYPE_GENERIC;
  item.TargetName = target;
  item.Persist = CRED_PERSIST_LOCAL_MACHINE;
  item.CredentialBlob = data;
  item.CredentialBlobSize = length;
  BOOL ok = CredWriteW(&item, 0);
  SecureZeroMemory(data, sizeof(data));
  return !ok;
}

// The service inherits the non-shareable writer as stdin. Its lifetime, including
// registration cleanup, owns the lease even if this contender exits unexpectedly.
static int serve(const wchar_t *lease, const wchar_t *binary) {
  SECURITY_ATTRIBUTES attributes = {sizeof(attributes), NULL, TRUE};
  HANDLE handle = CreateFileW(lease, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ, &attributes,
                              OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (handle == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_SHARING_VIOLATION ? 0 : 1;
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(handle, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return 1;
  wchar_t command[32768];
  if (swprintf_s(command, 32768, L"\"%ls\" serve --service", binary) < 0) return 1;
  STARTUPINFOW start = {0};
  start.cb = sizeof(start);
  start.dwFlags = STARTF_USESTDHANDLES;
  start.hStdInput = handle;
  // Only this helper may write the launch receipt. Keep the service's stdout
  // discarded and its diagnostic stream independent of the receipt pipe.
  HANDLE receipt = GetStdHandle(STD_OUTPUT_HANDLE);
  if (!SetHandleInformation(receipt, HANDLE_FLAG_INHERIT, 0)) return 1;
  start.hStdOutput = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 &attributes, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (start.hStdOutput == INVALID_HANDLE_VALUE) return 1;
  start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  PROCESS_INFORMATION child;
  if (!CreateProcessW(binary, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &start, &child)) return 1;
  CloseHandle(handle);
  CloseHandle(child.hThread);
  CloseHandle(start.hStdOutput);
  FILETIME created, exited, kernel, time;
  if (GetProcessTimes(child.hProcess, &created, &exited, &kernel, &time)) {
    char record[40];
    int length = sprintf_s(record, sizeof(record), "%lu %llu\n", child.dwProcessId,
                           ((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime);
    DWORD written;
    if (length > 0) WriteFile(receipt, record, (DWORD)length, &written, NULL);
  }
  CloseHandle(receipt);
  DWORD code;
  if (WaitForSingleObject(child.hProcess, INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess(child.hProcess, &code)) return 1;
  CloseHandle(child.hProcess);
  return (int)code;
}

// Only a complete table can disprove ownership. The caller also bounds the
// helper lifetime (750 ms), including time inside the Windows API.
typedef enum { SOCKET_MATCH = 0, SOCKET_MISMATCH = 1, SOCKET_UNAVAILABLE = 2 } SocketOwner;

static SocketOwner socketOwner(DWORD pid, int local, int remote) {
  DWORD size = 0;
  if (GetExtendedTcpTable(NULL, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0) != ERROR_INSUFFICIENT_BUFFER)
    return SOCKET_UNAVAILABLE;
  for (int attempt = 0; attempt < 3; attempt++) {
    const DWORD capacity = size;
    const size_t header = offsetof(MIB_TCPTABLE_OWNER_PID, table);
    if (capacity < header || capacity > 16 * 1024 * 1024) return SOCKET_UNAVAILABLE;
    MIB_TCPTABLE_OWNER_PID *table = malloc(capacity);
    if (!table) return SOCKET_UNAVAILABLE;
    DWORD error = GetExtendedTcpTable(table, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0);
    if (error != NO_ERROR) {
      free(table);
      if (error == ERROR_INSUFFICIENT_BUFFER && size > capacity) continue;
      return SOCKET_UNAVAILABLE;
    }
    if (size > capacity || size < header || table->dwNumEntries > (size - header) / sizeof(table->table[0])) {
      free(table);
      return SOCKET_UNAVAILABLE;
    }
    SocketOwner result = SOCKET_MISMATCH;
    for (DWORD i = 0; i < table->dwNumEntries; i++) {
      MIB_TCPROW_OWNER_PID row = table->table[i];
      if (row.dwOwningPid != pid || row.dwLocalAddr != htonl(INADDR_LOOPBACK) || ntohs((u_short)row.dwLocalPort) != local) continue;
      if ((!remote && row.dwState == MIB_TCP_STATE_LISTEN) ||
          (remote && row.dwState == MIB_TCP_STATE_ESTAB && row.dwRemoteAddr == htonl(INADDR_LOOPBACK) &&
           ntohs((u_short)row.dwRemotePort) == remote)) {
        result = SOCKET_MATCH;
        break;
      }
    }
    free(table);
    return result;
  }
  return SOCKET_UNAVAILABLE;
}

static SocketOwner listenerOwner(HANDLE process, DWORD pid, int port, const wchar_t *binary, FILETIME *created) {
  wchar_t image[32768];
  DWORD length = 32768;
  FILETIME exited, kernel, time;
  if (!QueryFullProcessImageNameW(process, 0, image, &length)) return SOCKET_UNAVAILABLE;
  if (_wcsicmp(image, binary)) return SOCKET_MISMATCH;
  if (!GetProcessTimes(process, created, &exited, &kernel, &time)) return SOCKET_UNAVAILABLE;
  SocketOwner result = socketOwner(pid, port, 0);
  if (result != SOCKET_MATCH) return result;
  DWORD state = WaitForSingleObject(process, 0);
  if (state == WAIT_OBJECT_0) return SOCKET_MISMATCH;
  return state == WAIT_TIMEOUT ? SOCKET_MATCH : SOCKET_UNAVAILABLE;
}

typedef struct {
  const wchar_t *image;
  PSID sid;
  HWND window;
  int rank;
} Desktop;

// EnumWindows is in Z order on this desktop. Keep a minimized or hidden frame
// as a fallback, ignoring Chromium utility windows and owned popups.
static BOOL CALLBACK findDesktop(HWND window, LPARAM data) {
  Desktop *target = (Desktop *)data;
  LONG extended = GetWindowLongW(window, GWL_EXSTYLE);
  if (GetWindow(window, GW_OWNER) || (extended & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE))) return TRUE;
  LONG style = GetWindowLongW(window, GWL_STYLE);
  if (style & WS_CHILD) return TRUE;
  // Fullscreen Rune removes its frame but retains its taskbar entry.
  if (!(extended & WS_EX_APPWINDOW) && !(style & (WS_CAPTION | WS_THICKFRAME | WS_SYSMENU))) return TRUE;
  RECT rect;
  if (!GetWindowRect(window, &rect) || IsRectEmpty(&rect)) return TRUE;
  int rank = !IsWindowVisible(window) ? 1 : IsIconic(window) ? 2 : 3;
  if (rank <= target->rank) return TRUE;

  DWORD pid;
  if (!GetWindowThreadProcessId(window, &pid)) return TRUE;
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return TRUE;
  wchar_t image[32768];
  DWORD size = _countof(image);
  if (QueryFullProcessImageNameW(process, 0, image, &size) && !_wcsicmp(image, target->image)) {
    BYTE buffer[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
    PSID sid = user(process, buffer);
    if (sid && EqualSid(sid, target->sid)) {
      target->window = window;
      target->rank = rank;
    }
  }
  CloseHandle(process);
  return TRUE;
}

// Lite runs with redirected profile directories. Start Electron with the normal
// Windows user's environment and no inherited handles, including supervisor pipes.
static int startFull(const wchar_t *image, const wchar_t *directory) {
  wchar_t command[32768];
  if (swprintf_s(command, _countof(command), L"\"%ls\"", image) < 0) return 1;
  HANDLE token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &token)) return 1;
  LPVOID env;
  BOOL ok = CreateEnvironmentBlock(&env, token, FALSE);
  CloseHandle(token);
  if (!ok) return 1;
  STARTUPINFOW startup = {0};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION child;
  ok = CreateProcessW(image, command, NULL, NULL, FALSE, CREATE_UNICODE_ENVIRONMENT, env, directory, &startup, &child);
  DestroyEnvironmentBlock(env);
  if (!ok) return 1;
  CloseHandle(child.hThread);
  CloseHandle(child.hProcess);
  return 0;
}

static int desktop(PSID sid, BOOL lite) {
  // The adapter is installed at resources\sigma-lite\sigma-windows.exe.
  wchar_t directory[32768], image[32768];
  DWORD size = GetModuleFileNameW(NULL, directory, _countof(directory));
  if (!size || size >= _countof(directory)) return 1;
  for (int i = 0; i < (lite ? 1 : 3); i++) {
    wchar_t *end = wcsrchr(directory, L'\\');
    if (!end) return 1;
    *end = 0;
  }
  const wchar_t *name = lite ? L"opencode-desktop.exe" : L"SigmaAgents.exe";
  if (swprintf_s(image, _countof(image), L"%ls\\%ls", directory, name) < 0) return 1;
  Desktop target = { image, sid, NULL, 0 };
  if (!EnumWindows(findDesktop, (LPARAM)&target)) return 1;
  HWND window = target.window;
  if (!window) {
    if (!lite) return startFull(image, directory);
    puts("absent");
    return 0;
  }
  if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
  if (!IsWindowVisible(window)) ShowWindow(window, SW_SHOW);
  if (!SetForegroundWindow(window) && GetForegroundWindow() != window) {
    // Windows can deny foreground activation even after Lite was restored.
    if (!lite || !IsWindowVisible(window)) return 1;
    FLASHWINFO flash = { sizeof(flash), window, FLASHW_TRAY, 3, 0 };
    FlashWindowEx(&flash);
    puts("background");
    return 0;
  }
  if (lite) puts("focused");
  return 0;
}

// Start the thin image outside the launcher's console and any enclosing
// kill-on-close job. The launcher owns the pipes, this helper never reads them.
static int launch(int argc, wchar_t **argv) {
  wchar_t line[32768] = L"";
  size_t used = 0;
  for (int i = 3; i < argc; ++i) {
    size_t length = wcslen(argv[i]);
    if (!length || wcschr(argv[i], L'"') || argv[i][length - 1] == L'\\' ||
        used + length + 4 > _countof(line)) return 1;
    if (used) line[used++] = L' ';
    line[used++] = L'"';
    memcpy(line + used, argv[i], length * sizeof(wchar_t));
    used += length;
    line[used++] = L'"';
    line[used] = 0;
  }
  HANDLE pipes[3] = {GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE),
                     GetStdHandle(STD_ERROR_HANDLE)};
  STARTUPINFOEXW startup = {0};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = pipes[0];
  startup.StartupInfo.hStdOutput = pipes[1];
  startup.StartupInfo.hStdError = pipes[2];
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &bytes);
  startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, bytes);
  if (!startup.lpAttributeList || !InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &bytes)) return 1;
  for (int i = 0; i < 3; ++i) {
    if (!SetHandleInformation(pipes[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return 1;
  }
  if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                 pipes, sizeof(pipes), NULL, NULL)) return 1;
  BOOL job;
  if (!IsProcessInJob(GetCurrentProcess(), NULL, &job)) return 1;
  DWORD flags = EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
  if (job) flags |= CREATE_BREAKAWAY_FROM_JOB;
  PROCESS_INFORMATION child;
  HANDLE launcher = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(argv[2], NULL, 10));
  if (!launcher || !CreateProcessW(argv[3], line, NULL, NULL, TRUE, flags, NULL, NULL, &startup.StartupInfo, &child)) return 1;
  CloseHandle(child.hThread);
  // libuv closes a child's stdin when it observes process exit. Relinquish
  // every pipe now but keep this process handle alive through bootstrap.
  for (int i = 0; i < 3; ++i) CloseHandle(pipes[i]);
  HANDLE wait[] = {launcher, child.hProcess};
  WaitForMultipleObjects(2, wait, FALSE, 27000);
  CloseHandle(launcher);
  CloseHandle(child.hProcess);
  return 0;
}

static int identity(DWORD pid, PSID sid) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (!process) return GetLastError() == ERROR_INVALID_PARAMETER ? 3 : 2;
  if (WaitForSingleObject(process, 0) == WAIT_OBJECT_0) return 3;
  BYTE buffer[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  PSID subject = user(process, buffer);
  if (!subject || !EqualSid(subject, sid)) return 2;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  PROCESSENTRY32W entry = {0};
  entry.dwSize = sizeof(entry);
  if (!Process32FirstW(snapshot, &entry)) return 2;
  while (entry.th32ProcessID != pid) if (!Process32NextW(snapshot, &entry)) return 2;
  wchar_t image[32768];
  DWORD length = _countof(image);
  FILETIME created, exited, kernel, time;
  if (!QueryFullProcessImageNameW(process, 0, image, &length) ||
      !GetProcessTimes(process, &created, &exited, &kernel, &time) ||
      WaitForSingleObject(process, 0) != WAIT_TIMEOUT) return 2;
  char utf8[4 * 32768];
  if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, image, -1, utf8, sizeof(utf8), NULL, NULL)) return 2;
  printf("%lu %llu %s\n", entry.th32ParentProcessID,
         ((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime, utf8);
  return 0;
}

int wmain(int argc, wchar_t **argv) {
  BYTE self[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE], other[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  PSID sid = user(GetCurrentProcess(), self);
  if (!sid) return argc == 5 && (!wcscmp(argv[1], L"peer") || !wcscmp(argv[1], L"owner")) ? 2 : 1;
  if (argc >= 4 && !wcscmp(argv[1], L"launch-lite")) return launch(argc, argv);
  if (argc == 3 && !wcscmp(argv[1], L"identity")) return identity(wcstoul(argv[2], NULL, 10), sid);
  if (argc == 2 && !wcscmp(argv[1], L"focus-lite")) return desktop(sid, TRUE);
  if (argc == 2 && !wcscmp(argv[1], L"open-full")) return desktop(sid, FALSE);
  if (argc == 3 && !wcscmp(argv[1], L"profile")) return profile(argv[2], sid);
  if (argc == 3 && !wcscmp(argv[1], L"legacy")) {
    DWORD flags = GetFileAttributesW(argv[2]);
    if (flags == INVALID_FILE_ATTRIBUTES || (flags & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) return 1;
    PSID owner;
    PSECURITY_DESCRIPTOR descriptor;
    if (GetNamedSecurityInfoW(argv[2], SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
                              &owner, NULL, NULL, NULL, &descriptor)) return 1;
    return !owner || !EqualSid(sid, owner);
  }
  if (argc == 3) return credential(argv[1], argv[2]);
  if (argc == 4 && !wcscmp(argv[1], L"serve")) return serve(argv[2], argv[3]);
  if (argc != 5) return 1;
  DWORD pid = wcstoul(argv[2], NULL, 10);
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (!process) return 2;
  PSID subject = user(process, other);
  if (!subject) {
    CloseHandle(process);
    return 2;
  }
  if (!wcscmp(argv[1], L"peer")) {
    SocketOwner result = EqualSid(sid, subject)
        ? socketOwner(pid, _wtoi(argv[3]), _wtoi(argv[4])) : SOCKET_MISMATCH;
    CloseHandle(process);
    if (result == SOCKET_UNAVAILABLE) return 2;
    return puts(result == SOCKET_MATCH ? "accepted" : "rejected") == EOF ? 2 : 0;
  }
  FILETIME created;
  SocketOwner result = !wcscmp(argv[1], L"owner") && EqualSid(sid, subject)
      ? listenerOwner(process, pid, _wtoi(argv[3]), argv[4], &created) : SOCKET_MISMATCH;
  CloseHandle(process);
  if (result != SOCKET_MATCH) return result;
  printf("%llu\n", ((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime);
  return 0;
}
