#!/bin/sh
# Feed the reviewed probe and a bounded answer via stdin. Nothing is installed.
set -eu
stage=STAGE_NAME
answer="$2/ANSWER_FILE"
probe="$3/probe.py"
if [ ! -f "$answer" ] || [ ! -f "$probe" ]; then echo '缺少作答或探针'; exit 2; fi
if [ "$(wc -c < "$answer")" -gt 2048 ]; then echo '作答超过 2048 字节'; exit 1; fi
encoded=$(base64 < "$answer" | tr -d '\r\n')
emit() {
  cat "$probe"
  printf "\nrun('%s','%s')\n" "$stage" "$encoded"
}
if command -v wsl.exe >/dev/null 2>&1; then
  emit | MSYS2_ARG_CONV_EXCL='*' wsl.exe -d Ubuntu-22.04 -- bash --noprofile --norc -c 'cd /tmp && source /opt/ros/humble/setup.bash && timeout 35s python3 -I -B -'
elif [ -r /opt/ros/humble/setup.bash ]; then
  emit | bash --noprofile --norc -c 'cd /tmp && source /opt/ros/humble/setup.bash && timeout 35s python3 -I -B -'
else
  echo '需要 Ubuntu 22.04 和 ROS 2 Humble。Windows 端请检查 WSL 及 Git for Windows。'
  exit 2
fi
