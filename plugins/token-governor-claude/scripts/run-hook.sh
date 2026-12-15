#!/bin/sh
# Token Governor Claude Code hook launcher.
# Pre-resolves Node.js outside the current workspace/CWD before launching Node
# so untrusted workspace decoy executables cannot hijack hooks on Windows when
# NoDefaultCurrentDirectoryInExePath is unset or when '.' is on PATH.

export NoDefaultCurrentDirectoryInExePath=1
ORIG_PATH=${PATH:-}
PATH='/usr/bin:/bin'
export PATH

fail_open() {
  printf '{}\n'
  exit 0
}

case "${OS:-}" in
  Windows_NT)
    IS_WIN=1
    ;;
  *)
    case "$(uname -s 2>/dev/null)" in
      MINGW*|MSYS*|CYGWIN*) IS_WIN=1 ;;
      *) IS_WIN=0 ;;
    esac
    ;;
esac

if [ "$IS_WIN" -eq 1 ]; then
  NODE_NAME=node.exe
else
  NODE_NAME=node
fi

HAS_CYGPATH=0
if [ "$IS_WIN" -eq 1 ] && command -v cygpath >/dev/null 2>&1; then
  HAS_CYGPATH=1
fi

HAS_READLINK=0
if command -v readlink >/dev/null 2>&1; then
  HAS_READLINK=1
fi

# Pure POSIX dirname helper (0 forks); sets DIRNAME_OUT.
posix_dirname() {
  pd_p=$1
  while [ "$pd_p" != "/" ] && [ "${pd_p%/}" != "$pd_p" ]; do
    pd_p=${pd_p%/}
  done
  case "$pd_p" in
    /*/*) DIRNAME_OUT=${pd_p%/*} ;;
    /*) DIRNAME_OUT=/ ;;
    */*) DIRNAME_OUT=${pd_p%/*} ;;
    *) DIRNAME_OUT=. ;;
  esac
}

# Pure POSIX ASCII lowercase helper (0 forks, only called on IS_WIN=1); sets LOWER_OUT.
ascii_lower() {
  al_in=$1
  case "$al_in" in
    *[A-Z]*) ;;
    *)
      LOWER_OUT=$al_in
      return 0
      ;;
  esac
  al_out=''
  al_rest=$al_in
  while [ -n "$al_rest" ]; do
    al_tail=${al_rest#?}
    al_ch=${al_rest%"$al_tail"}
    al_rest=$al_tail
    case "$al_ch" in
      A) al_ch=a ;; B) al_ch=b ;; C) al_ch=c ;; D) al_ch=d ;; E) al_ch=e ;;
      F) al_ch=f ;; G) al_ch=g ;; H) al_ch=h ;; I) al_ch=i ;; J) al_ch=j ;;
      K) al_ch=k ;; L) al_ch=l ;; M) al_ch=m ;; N) al_ch=n ;; O) al_ch=o ;;
      P) al_ch=p ;; Q) al_ch=q ;; R) al_ch=r ;; S) al_ch=s ;; T) al_ch=t ;;
      U) al_ch=u ;; V) al_ch=v ;; W) al_ch=w ;; X) al_ch=x ;; Y) al_ch=y ;;
      Z) al_ch=z ;;
    esac
    al_out="${al_out}${al_ch}"
  done
  LOWER_OUT=$al_out
}

# Resolve the plugin scripts/ directory from $0 and verify the JS hook exists.
SELF_PATH=$0
if [ "$HAS_CYGPATH" -eq 1 ]; then
  case "$SELF_PATH" in
    *\\*)
      SELF_CONV=$(cygpath -u -- "$SELF_PATH" 2>/dev/null || true)
      [ -n "$SELF_CONV" ] && SELF_PATH=$SELF_CONV
      ;;
  esac
fi

posix_dirname "$SELF_PATH"
SCRIPT_DIR=$(CDPATH= cd -- "$DIRNAME_OUT" 2>/dev/null && pwd -P) || fail_open
SCRIPT_JS="$SCRIPT_DIR/token-governor-claude.js"
if [ ! -f "$SCRIPT_JS" ]; then
  fail_open
fi

# Canonicalize a physical directory path for containment checks; sets NORM_OUT.
# On Windows Git Bash, unifies MSYS mounts (/tmp, /c/...) and 8.3 short paths
# into lowercased drive-letter paths (drive:/path).
norm_for_cmp() {
  nfc_path=$1
  [ -n "$nfc_path" ] || return 1
  if [ "$IS_WIN" -eq 1 ]; then
    nfc_need_cyg=0
    case "$nfc_path" in
      *~*) nfc_need_cyg=1 ;;
      /[A-Za-z]|/[A-Za-z]/*) ;;
      [A-Za-z]:|[A-Za-z]:/*) ;;
      *) nfc_need_cyg=1 ;;
    esac
    if [ "$nfc_need_cyg" -eq 1 ] && [ "$HAS_CYGPATH" -eq 1 ]; then
      nfc_win=$(cygpath -m -l -- "$nfc_path" 2>/dev/null || true)
      [ -n "$nfc_win" ] && nfc_path=$nfc_win
    fi
    case "$nfc_path" in
      /[A-Za-z])
        nfc_drv=${nfc_path#/}
        nfc_path="${nfc_drv}:"
        ;;
      /[A-Za-z]/*)
        nfc_no_lead=${nfc_path#/}
        nfc_drv=${nfc_no_lead%%/*}
        nfc_rest=${nfc_no_lead#*/}
        nfc_path="${nfc_drv}:/${nfc_rest}"
        ;;
    esac
    ascii_lower "$nfc_path"
    nfc_path=$LOWER_OUT
  fi
  while [ "$nfc_path" != "/" ] && [ "${nfc_path%/}" != "$nfc_path" ]; do
    nfc_path=${nfc_path%/}
  done
  NORM_OUT=$nfc_path
  return 0
}

is_inside_dir() {
  iid_dir=$1
  iid_root=$2
  [ -n "$iid_root" ] || return 1
  [ "$iid_dir" = "$iid_root" ] && return 0
  if [ "$iid_root" = "/" ]; then
    return 1
  fi
  if [ "$IS_WIN" -eq 1 ]; then
    case "$iid_root" in
      /?|?:) return 1 ;;
    esac
  fi
  case "$iid_dir" in
    "$iid_root"/*) return 0 ;;
    *) return 1 ;;
  esac
}

is_blocked_dir() {
  ibd_norm=$1
  [ -n "$ibd_norm" ] || return 0
  if is_inside_dir "$ibd_norm" "$CWD_NORM"; then
    return 0
  fi
  if [ -n "$PROJ_NORM" ] && is_inside_dir "$ibd_norm" "$PROJ_NORM"; then
    return 0
  fi
  return 1
}

# Resolve symlink target's physical parent directory; sets RTD_OUT.
resolve_symlink_dir_norm() {
  rtd_file=$1
  if [ "$HAS_READLINK" -ne 1 ]; then
    return 1
  fi
  if rtd_real=$(readlink -f -- "$rtd_file" 2>/dev/null) && [ -n "$rtd_real" ]; then
    posix_dirname "$rtd_real"
    rtd_raw=$(CDPATH= cd -- "$DIRNAME_OUT" 2>/dev/null && pwd -P) || return 1
    norm_for_cmp "$rtd_raw" || return 1
    RTD_OUT=$NORM_OUT
    return 0
  fi

  # Fallback symlink chase for BSD/macOS where readlink -f may be unavailable.
  rtd_cur=$rtd_file
  rtd_hops=0
  while [ -L "$rtd_cur" ]; do
    rtd_hops=$((rtd_hops + 1))
    if [ "$rtd_hops" -gt 40 ]; then
      return 1
    fi
    posix_dirname "$rtd_cur"
    rtd_dir=$(CDPATH= cd -- "$DIRNAME_OUT" 2>/dev/null && pwd -P) || return 1
    rtd_link=$(readlink -- "$rtd_cur" 2>/dev/null) || return 1
    case "$rtd_link" in
      /*) rtd_cur=$rtd_link ;;
      *) rtd_cur="$rtd_dir/$rtd_link" ;;
    esac
  done
  posix_dirname "$rtd_cur"
  rtd_raw=$(CDPATH= cd -- "$DIRNAME_OUT" 2>/dev/null && pwd -P) || return 1
  norm_for_cmp "$rtd_raw" || return 1
  RTD_OUT=$NORM_OUT
  return 0
}

check_candidate_dir() {
  ccd_entry=$1
  [ -n "$ccd_entry" ] || return 1
  while [ "$ccd_entry" != "/" ] && [ "${ccd_entry%/}" != "$ccd_entry" ]; do
    ccd_entry=${ccd_entry%/}
  done
  if [ "$ccd_entry" = "/" ]; then
    ccd_probe="/$NODE_NAME"
  else
    ccd_probe="$ccd_entry/$NODE_NAME"
  fi
  # Fast pre-check before any subshell/canonicalization forks.
  if [ ! -f "$ccd_probe" ] || [ ! -x "$ccd_probe" ]; then
    return 1
  fi
  ccd_raw=$(CDPATH= cd -- "$ccd_entry" 2>/dev/null && pwd -P) || return 1
  norm_for_cmp "$ccd_raw" || return 1
  if is_blocked_dir "$NORM_OUT"; then
    return 1
  fi
  if [ "$ccd_raw" = "/" ]; then
    ccd_cand="/$NODE_NAME"
  else
    ccd_cand="$ccd_raw/$NODE_NAME"
  fi
  if [ ! -f "$ccd_cand" ] || [ ! -x "$ccd_cand" ]; then
    return 1
  fi
  if [ -L "$ccd_cand" ]; then
    resolve_symlink_dir_norm "$ccd_cand" || return 1
    if is_blocked_dir "$RTD_OUT"; then
      return 1
    fi
  fi
  NODE_BIN=$ccd_cand
  return 0
}

CWD_RAW=$(pwd -P 2>/dev/null || pwd 2>/dev/null) || fail_open
norm_for_cmp "$CWD_RAW" || fail_open
CWD_NORM=$NORM_OUT

PROJ_NORM=''
if [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then
  if PROJ_RAW=$(CDPATH= cd -- "$CLAUDE_PROJECT_DIR" 2>/dev/null && pwd -P); then
    if norm_for_cmp "$PROJ_RAW"; then
      PROJ_NORM=$NORM_OUT
    fi
  fi
fi

NODE_BIN=''

# 1. Walk absolute $ORIG_PATH entries without modifying IFS or invoking globbing.
PATH_REMAINING=$ORIG_PATH
while [ -n "$PATH_REMAINING" ]; do
  case "$PATH_REMAINING" in
    *:*)
      entry=${PATH_REMAINING%%:*}
      PATH_REMAINING=${PATH_REMAINING#*:}
      ;;
    *)
      entry=$PATH_REMAINING
      PATH_REMAINING=''
      ;;
  esac
  case "$entry" in
    ''|.|..|./*|../*) continue ;;
    //*)
      if [ "$IS_WIN" -eq 1 ]; then
        continue
      fi
      ;;
    /*) ;;
    *) continue ;;
  esac
  if check_candidate_dir "$entry"; then
    break
  fi
done

# 2. Trusted system fallback locations when $ORIG_PATH yields no safe external node.
if [ -z "$NODE_BIN" ]; then
  if [ "$IS_WIN" -eq 1 ]; then
    PF_DIR=${ProgramFiles:-${PROGRAMFILES:-}}
    if [ -n "$PF_DIR" ]; then
      if PF_RAW=$(CDPATH= cd -- "$PF_DIR/nodejs" 2>/dev/null && pwd -P); then
        check_candidate_dir "$PF_RAW" || true
      fi
    fi
    if [ -z "$NODE_BIN" ]; then
      check_candidate_dir '/c/Program Files/nodejs' || true
    fi
  else
    for fb_dir in /usr/local/bin /opt/homebrew/bin /usr/bin; do
      if check_candidate_dir "$fb_dir"; then
        break
      fi
    done
  fi
fi

if [ -z "$NODE_BIN" ]; then
  fail_open
fi

SCRIPT_JS_EXEC=$SCRIPT_JS
if [ "$IS_WIN" -eq 1 ]; then
  case "$SCRIPT_JS" in
    /[A-Za-z]/*)
      sje_no_lead=${SCRIPT_JS#/}
      sje_drv=${sje_no_lead%%/*}
      sje_rest=${sje_no_lead#*/}
      SCRIPT_JS_EXEC="${sje_drv}:/${sje_rest}"
      ;;
    *)
      if [ "$HAS_CYGPATH" -eq 1 ]; then
        SCRIPT_JS_WIN=$(cygpath -m -- "$SCRIPT_JS" 2>/dev/null || true)
        [ -n "$SCRIPT_JS_WIN" ] && SCRIPT_JS_EXEC=$SCRIPT_JS_WIN
      fi
      ;;
  esac
fi

PATH=$ORIG_PATH
export PATH
exec "$NODE_BIN" "$SCRIPT_JS_EXEC" "$@"
