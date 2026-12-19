from pathlib import Path
import subprocess


def compile_scope_tool(source, directory, output, flags):
    subprocess.run([
        "gcc", "-Wall", "-Wextra", "-Werror", "-O2", "-Wl,--build-id=none",
        f'-DGCONV_DIR="{directory}"', *flags, "-o", output, source,
    ], check=True)


def main():
    architecture = subprocess.check_output(["dpkg-architecture", "-qDEB_HOST_MULTIARCH"], text=True).strip()
    directory = f"/usr/lib/{architecture}/gconv"
    source = Path(__file__).with_name("conversion-scope.c")
    probe = Path("/rootfs/usr/libexec/lash-her/libc6-conversion-scope")
    probe.parent.mkdir(parents=True, exist_ok=True)
    compile_scope_tool(source, directory, probe, [])
    compile_scope_tool(source, directory, "/prune-legacy-glibc-converters", ["-static", "-DPRUNE"])
    Path("/libc6-reference").mkdir()
    # Export the expected probe bytes independently of the final image.
    Path("/libc6-reference/libc6-conversion-scope").write_bytes(probe.read_bytes())


if __name__ == "__main__":
    main()
