#!/usr/bin/env bash
# memsample.sh <out-prefix> -- <command...>
# 명령을 실행하고 200ms마다 프로세스 트리 전체 RSS를 잰다. 최고치와 그때의 프로세스별 내역을 남긴다.
out=$1; shift; [ "$1" = "--" ] && shift
"$@" >"$out.stdout" 2>"$out.stderr" &
root=$!
peak=0; peak_self=0; : >"$out.peak"
while kill -0 "$root" 2>/dev/null; do
  snap=$(ps -axo pid=,ppid=,rss=,comm= | awk -v r="$root" '
    { pid[NR]=$1; pp[NR]=$2; rss[NR]=$3; $1=$2=$3=""; cmd[NR]=$0; n=NR }
    END { inT[r]=1; ch=1; while (ch) { ch=0; for (i=1;i<=n;i++) if (!inT[pid[i]] && inT[pp[i]]) { inT[pid[i]]=1; ch=1 } }
          for (i=1;i<=n;i++) if (inT[pid[i]]) printf "%d %d%s\n", pid[i], rss[i], cmd[i] }')
  total=$(awk '{s+=$2} END {print s+0}' <<<"$snap")
  self=$(awk -v r="$root" '$1==r {print $2}' <<<"$snap")
  [ "${self:-0}" -gt "$peak_self" ] && peak_self=$self
  if [ "$total" -gt "$peak" ]; then peak=$total; echo "$snap" >"$out.peak"; fi
  perl -e 'select(undef,undef,undef,0.2)'
done
wait "$root"; code=$?
printf '종료코드 %d | 트리 최고 %.1f MB | 본체 최고 %.1f MB\n' "$code" "$(echo "$peak/1024" | bc -l)" "$(echo "$peak_self/1024" | bc -l)"
echo "-- 최고 시점 프로세스별 --"; sort -k2 -nr "$out.peak" | awk '{printf "%8.1f MB  ", $2/1024; $1=$2=""; print}' | head -8
