#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <iconv.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *const disabled_modules[] = {
    GCONV_DIR "/CP1255.so",
    GCONV_DIR "/CP1258.so",
};

#ifdef PRUNE
int main(void)
{
    for (size_t index = 0; index < sizeof(disabled_modules) / sizeof(disabled_modules[0]); index++) {
        if (unlink(disabled_modules[index]) != 0) {
            return EXIT_FAILURE;
        }
    }
    return EXIT_SUCCESS;
}
#else
static int missing(const char *path)
{
    struct stat entry;
    return lstat(path, &entry) == -1 && errno == ENOENT;
}

static int denied(const char *to, const char *from)
{
    iconv_t converter = iconv_open(to, from);
    if (converter != (iconv_t) -1) {
        iconv_close(converter);
        return 0;
    }
    return errno == EINVAL;
}

static int conversion_works(const char *encoding, const char *input, size_t length, const char *expected)
{
    iconv_t converter = iconv_open("UTF-8", encoding);
    if (converter == (iconv_t) -1) {
        return 0;
    }
    char sample[8] = {0};
    memcpy(sample, input, length);
    char output[8] = {0};
    char *source = sample, *destination = output;
    size_t available = sizeof(output);
    const size_t result = iconv(converter, &source, &length, &destination, &available);
    iconv_close(converter);
    return result == 0 && length == 0 && strcmp(output, expected) == 0;
}

int main(void)
{
    // The upstream issue requires these legacy character sets. Test the legitimate
    // conversion interface with no external locale or converter paths.
    if (getenv("LOCPATH") != NULL || getenv("GCONV_PATH") != NULL ||
        getenv("LD_PRELOAD") != NULL || getenv("LD_LIBRARY_PATH") != NULL ||
        !missing("/usr/lib/locale") || !missing("/usr/share/i18n")) {
        return EXIT_FAILURE;
    }
    for (size_t index = 0; index < sizeof(disabled_modules) / sizeof(disabled_modules[0]); index++) {
        if (!missing(disabled_modules[index])) {
            return EXIT_FAILURE;
        }
    }
    const char *const encodings[] = { "CP1255", "WINDOWS-1255", "CP1258", "WINDOWS-1258" };
    for (size_t index = 0; index < sizeof(encodings) / sizeof(encodings[0]); index++) {
        if (!denied("UTF-8", encodings[index]) || !denied(encodings[index], "UTF-8") ||
            !denied(encodings[index], "WCHAR_T")) {
            return EXIT_FAILURE;
        }
    }
    if (!conversion_works("UTF-8", "\303\251", 2, "\303\251") ||
        !conversion_works("CP1252", "\351", 1, "\303\251")) {
        return EXIT_FAILURE;
    }
    puts("GLIBC_LEGACY_CONVERTERS_ABSENT");
    return EXIT_SUCCESS;
}
#endif
