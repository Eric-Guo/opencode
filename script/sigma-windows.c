// Private desktop adapter. Only opaque enrollment IDs cross the command line.
#define WIN32_LEAN_AND_MEAN
#define UNICODE
#define _UNICODE
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <wincred.h>
#include <aclapi.h>
#include <stdio.h>
#include <stdint.h>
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
  swprintf_s(target, 96, L"SigmaAgents QA/%ls", id);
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
  start.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  PROCESS_INFORMATION child;
  if (!CreateProcessW(binary, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &start, &child)) return 1;
  CloseHandle(handle);
  CloseHandle(child.hThread);
  DWORD code;
  if (WaitForSingleObject(child.hProcess, INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess(child.hProcess, &code)) return 1;
  CloseHandle(child.hProcess);
  return (int)code;
}

static int socketOwner(DWORD pid, int local, int remote) {
  DWORD size = 0;
  if (GetExtendedTcpTable(NULL, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0) != ERROR_INSUFFICIENT_BUFFER) return 1;
  MIB_TCPTABLE_OWNER_PID *table = malloc(size);
  if (!table || GetExtendedTcpTable(table, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0)) return 1;
  for (DWORD i = 0; i < table->dwNumEntries; i++) {
    MIB_TCPROW_OWNER_PID row = table->table[i];
    if (row.dwOwningPid != pid || row.dwLocalAddr != htonl(INADDR_LOOPBACK) || ntohs((u_short)row.dwLocalPort) != local) continue;
    if (!remote && row.dwState == MIB_TCP_STATE_LISTEN) return 0;
    if (remote && row.dwState == MIB_TCP_STATE_ESTAB && row.dwRemoteAddr == htonl(INADDR_LOOPBACK) &&
        ntohs((u_short)row.dwRemotePort) == remote) return 0;
  }
  return 1;
}

int wmain(int argc, wchar_t **argv) {
  BYTE self[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE], other[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  PSID sid = user(GetCurrentProcess(), self);
  if (!sid) return 1;
  if (argc == 3 && !wcscmp(argv[1], L"profile")) return profile(argv[2], sid);
  if (argc == 3) return credential(argv[1], argv[2]);
  if (argc == 4 && !wcscmp(argv[1], L"serve")) return serve(argv[2], argv[3]);
  if (argc != 5) return 1;
  DWORD pid = wcstoul(argv[2], NULL, 10);
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (!process) return 1;
  PSID subject = user(process, other);
  if (!subject || !EqualSid(sid, subject)) return 1;
  if (!wcscmp(argv[1], L"peer")) {
    if (socketOwner(pid, _wtoi(argv[3]), _wtoi(argv[4])) == 0) puts("accepted");
    return 0;
  }
  if (wcscmp(argv[1], L"owner")) return 1;
  wchar_t image[32768];
  DWORD length = 32768;
  FILETIME created, exited, kernel, time;
  if (!QueryFullProcessImageNameW(process, 0, image, &length) || _wcsicmp(image, argv[4]) ||
      !GetProcessTimes(process, &created, &exited, &kernel, &time) ||
      socketOwner(pid, _wtoi(argv[3]), 0) || WaitForSingleObject(process, 0) != WAIT_TIMEOUT) return 1;
  printf("%llu\n", ((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime);
  return 0;
}
