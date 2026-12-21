// LaunchServices needs a native executable. Keep the same PID through Python and Rune.
#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <unistd.h>

int main(int argc, char **argv) {
    char path[PATH_MAX], issuer[PATH_MAX];
    uint32_t size = sizeof(path);
    if (_NSGetExecutablePath(path, &size)) return 1;
    int n = snprintf(issuer, sizeof(issuer), "%s/../Resources/launch.py", dirname(path));
    if (n < 0 || (size_t)n >= sizeof(issuer)) return 1;
    char *args[] = {"python3", "-I", issuer, NULL, NULL, NULL};
    if (argc == 3) {
        args[3] = argv[1];
        args[4] = argv[2];
    }
    execv("/usr/bin/python3", args);
    return 1;
}
