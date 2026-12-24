// The same signed adapter owns Keychain access for both desktops and the service.
// Only the opaque enrollment ID travels on argv. Credentials travel on pipes.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <fcntl.h>
#include <unistd.h>

int main(int argc, char **argv) {
  @autoreleasepool {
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
#ifdef SIGMA_QA
      (__bridge id)kSecAttrService: @"SigmaAgents QA",
#else
      (__bridge id)kSecAttrService: @"SigmaAgents Lite dev",
#endif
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
