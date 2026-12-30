// The same signed adapter owns Keychain access for both desktops and the service.
// Only the opaque enrollment ID travels on argv. Credentials travel on pipes.
#import <AppKit/AppKit.h>
#import <Security/Security.h>
#include <fcntl.h>
#include <libproc.h>
#include <signal.h>
#include <unistd.h>

static int focusLite(void) {
  NSString *directory = NSProcessInfo.processInfo.arguments.firstObject.stringByDeletingLastPathComponent;
  NSString *lite = [directory stringByAppendingPathComponent:@"SigmaAgents Lite"];
  for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
    if (![app.executableURL.path isEqualToString:lite]) continue;
    // Rune handles a Dock reopen by restoring its window, including after Hide or Minimize.
    if (app.hidden) [app unhide];
    NSAppleEventDescriptor *event = [NSAppleEventDescriptor
        appleEventWithEventClass:kCoreEventClass
                         eventID:kAEReopenApplication
                targetDescriptor:[NSAppleEventDescriptor descriptorWithProcessIdentifier:app.processIdentifier]
                        returnID:kAutoGenerateReturnID
                   transactionID:kAnyTransactionID];
    NSError *error = nil;
    [event sendEventWithOptions:kAENoReply | kAENeverInteract timeout:1 error:&error];
    if (error) return 1;
    puts("focused");
    return 0;
  }
  puts("absent");
  return 0;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc == 3 && !strcmp(argv[1], "identity")) {
      pid_t pid = atoi(argv[2]);
      if (pid <= 1) return 1;
      if (kill(pid, 0) == -1 && errno == ESRCH) return 3;
      struct proc_bsdinfo info = {0};
      char image[PROC_PIDPATHINFO_MAXSIZE];
      if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info) ||
          info.pbi_uid != getuid() || proc_pidpath(pid, image, sizeof(image)) <= 0) return 2;
      printf("%u %llu.%06llu %s\n", info.pbi_ppid, info.pbi_start_tvsec, info.pbi_start_tvusec, image);
      return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "focus-lite")) return focusLite();
    if (argc == 4 && !strcmp(argv[1], "serve")) {
      // ProcessOwner's directory lease is Linux-only. Carry a macOS exclusive
      // lock through exec and all the way through registration cleanup.
      int fd = open(argv[2], O_RDWR | O_CREAT | O_EXLOCK | O_NONBLOCK | O_NOFOLLOW, 0600);
      if (fd < 0) return errno == EWOULDBLOCK ? 0 : 1;
      if (fd != 3 && dup2(fd, 3) < 0) return 1;
      if (fd != 3) close(fd);
      execl(argv[3], argv[3], "serve", "--service", NULL);
      return 1;
    }
    if (argc != 3) return 1;
    NSMutableDictionary *query = [@{
      (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
      (__bridge id)kSecAttrService: @"SigmaAgents",
      (__bridge id)kSecAttrAccount: [NSString stringWithUTF8String:argv[2]],
    } mutableCopy];
    if (!strcmp(argv[1], "add")) {
      query[(__bridge id)kSecValueData] = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
      return SecItemAdd((__bridge CFDictionaryRef)query, NULL) != errSecSuccess;
    }
    if (!strcmp(argv[1], "delete")) {
      OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
      return status != errSecSuccess && status != errSecItemNotFound;
    }
    if (strcmp(argv[1], "read")) return 1;
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef data;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &data) != errSecSuccess) return 1;
    [[NSFileHandle fileHandleWithStandardOutput] writeData:CFBridgingRelease(data)];
    return 0;
  }
}
