# CloudFormation substitutes only typed template parameters and AWS pseudo-parameters.
umask 077
export PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin AWS_PAGER=
test "$(uname -m)" = x86_64
test -f /etc/os-release
grep -qx 'ID="amzn"' /etc/os-release
test ! -e /etc/lash-her/ephemeral-staging-ami-v1
systemctl is-active --quiet lash-her-expiry.timer
base=/var/lib/lash-her-toolchain-v1
mkdir -m 0700 "$base"
archive="$base/toolchain.tar"
received=no
for attempt in $(seq 1 12); do
  test "$(date +%s)" -lt "$((${ExpiresEpoch}-120))"
  if timeout 25 /usr/bin/aws --region '${AWS::Region}' --cli-connect-timeout 5 --cli-read-timeout 15 \
    s3api get-object --expected-bucket-owner '${AWS::AccountId}' --bucket '${FoundationBucket}' \
    --key 'bootstrap/${LaunchReleaseId}/${LaunchNonce}/${ToolchainSha256}.tar' --version-id '${ToolchainVersion}' "$archive" >/dev/null; then
    received=yes
    break
  fi
  sleep 5
done
test "$received" = yes
printf '%s  %s\n' '${ToolchainSha256}' "$archive" | sha256sum --check --status

printf '%s\n' containerd containerd-shim-runc-v2 ctr docker docker-compose docker-init docker-proxy dockerd node runc > "$base/names"
tar -tf "$archive" | LC_ALL=C sort > "$base/actual"
cmp "$base/names" "$base/actual"
for file in docker dockerd docker-init docker-proxy containerd containerd-shim-runc-v2 ctr runc node; do
  test ! -e "/usr/local/bin/$file"
  tar -xOf "$archive" -- "$file" > "$base/$file"
  test -s "$base/$file"
  install -m 0755 "$base/$file" "/usr/local/bin/$file"
done
mkdir -p /usr/local/lib/docker/cli-plugins /etc/docker /etc/lash-her
test ! -e /usr/local/lib/docker/cli-plugins/docker-compose
tar -xOf "$archive" -- docker-compose > "$base/docker-compose"
test -s "$base/docker-compose"
install -m 0755 "$base/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose
test ! -e /etc/docker/daemon.json
printf '%s\n' '{"features":{"containerd-snapshotter":true}}' > /etc/docker/daemon.json
cat > /etc/systemd/system/lash-her-ephemeral-containerd.service <<'UNIT'
[Unit]
Description=Local container runtime for the owned ephemeral EC2 release
[Service]
Environment=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
ExecStart=/usr/local/bin/containerd
Restart=on-failure
UNIT
cat > /etc/systemd/system/lash-her-ephemeral-docker.service <<'UNIT'
[Unit]
Description=Local Docker daemon for the owned ephemeral EC2 release
Requires=lash-her-ephemeral-containerd.service
After=lash-her-ephemeral-containerd.service
[Service]
Environment=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
ExecStart=/usr/local/bin/dockerd --host=unix:///var/run/docker.sock --containerd=/run/containerd/containerd.sock
Restart=on-failure
UNIT
if ! command -v iptables >/dev/null; then
  timeout 150 /usr/bin/dnf -y --setopt=install_weak_deps=False --setopt=gpgcheck=True install iptables-nft
fi
command -v iptables >/dev/null
systemctl daemon-reload
systemctl enable lash-her-ephemeral-containerd.service lash-her-ephemeral-docker.service
systemctl --no-block start lash-her-ephemeral-docker.service
ready=no
for attempt in $(seq 1 30); do
  test "$(date +%s)" -lt "$((${ExpiresEpoch}-120))"
  if test "$(timeout 4 docker version --format '{{.Server.Os}}/{{.Server.Arch}}' 2>/dev/null)" = linux/amd64; then
    ready=yes
    break
  fi
  sleep 2
done
test "$ready" = yes
test "$(node --version)" = 'v24.18.0'
test "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" = linux/amd64
test "$(docker info --format '{{.DriverStatus}}')" = '[[driver-type io.containerd.snapshotter.v1]]'
test "$(docker version --format '{{.Server.Version}}')" = 29.4.0
compose_version=$(docker compose version --short)
case "$compose_version" in 5.6.0|v5.6.0) ;; *) exit 1 ;; esac
test -S /run/containerd/containerd.sock
test -S /var/run/docker.sock
systemctl is-active --quiet lash-her-expiry.timer
install -m 0444 /dev/null /etc/lash-her/ephemeral-staging-ami-v1
node --input-type=module - '${LaunchReleaseId}' '${LaunchNonce}' '${CandidateSha256}' '${ToolchainSha256}' '${ExpiresEpoch}' > "$base/ready.json" <<'JS'
import assert from "node:assert/strict";
const [releaseId,nonce,candidateSha256,toolchainSha256,expiry]=process.argv.slice(2);
const root="http://169.254.169.254/latest";
const grant=await fetch(root+"/api/token",{method:"PUT",redirect:"error",signal:AbortSignal.timeout(3000),
  headers:{"X-aws-ec2-metadata-token-ttl-seconds":"60"}});
assert.ok(grant.ok);
const token=await grant.text();
const response=await fetch(root+"/meta-data/instance-id",{redirect:"error",signal:AbortSignal.timeout(3000),
  headers:{"X-aws-ec2-metadata-token":token}});
assert.ok(response.ok);
const instanceId=await response.text();
assert.match(instanceId,/^i-[a-f0-9]{17}$/u);
console.log(JSON.stringify({releaseId,nonce,candidateSha256,toolchainSha256,expiresEpoch:Number(expiry),instanceId}));
JS
timeout 30 /usr/bin/aws --region '${AWS::Region}' s3api put-object --expected-bucket-owner '${AWS::AccountId}' \
  --bucket '${FoundationBucket}' --key 'bootstrap/${LaunchReleaseId}/${LaunchNonce}.ready.json' \
  --body "$base/ready.json" --if-none-match '*' --server-side-encryption AES256 >/dev/null
