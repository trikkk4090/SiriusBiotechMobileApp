#!/bin/bash
# Only a newly allocated, private regular file may be formatted. Never accept a device as input.
disk=/srv/sirius
store=/var/lib/sirius-vps
key=/etc/sirius-vps/disk.key
mapper=sirius-vps-data
device=/dev/mapper/$mapper
volume=$store/data.luks

open_storage() {
    local free size tmp expected
    install -d -m 0700 "$store" /etc/sirius-vps
    if [[ ! -e $volume ]]; then
        [[ ! -e $key && ! -e $device && ! -e $store/installed && -s /run/sirius-vps/initial.dump ]] ||
            fail "Missing storage. Restore the original volume and key."
        [[ ! -e $disk || ( -d $disk && ! -L $disk && -z $(ls -A "$disk") ) ]] || fail "$disk must be empty"
        mountpoint -q "$disk" && fail "Mount point in use"
        free=$(df -BG --output=avail "$store" | tail -1 | tr -dc '0-9')
        size=$(( (free - 1) * 2 / 3 ))
        if ((size > 32)); then size=32; fi
        ((size >= 6)) || fail "Insufficient free space for the encrypted volume"
        tmp=$(mktemp "$store/new.XXXXXXXX")
        fallocate -l "${size}G" "$tmp"
        openssl rand -out "$key" 64
        cryptsetup luksFormat --type luks2 --batch-mode --key-file "$key" "$tmp"
        cryptsetup open --key-file "$key" "$tmp" "$mapper"
        mkfs.ext4 -q "$device"
        mv "$tmp" "$volume"
    fi
    [[ -f $volume && ! -L $volume && -s $key && ! -L $key ]] || fail "Invalid volume or key"
    if [[ ! -e $device ]]; then cryptsetup open --key-file "$key" "$volume" "$mapper"; fi
    expected=$(cryptsetup luksUUID "$volume")
    [[ -n $expected && $(dmsetup info -c --noheadings -o uuid "$mapper") == "CRYPT-LUKS2-${expected//-/}-$mapper" ]] ||
        fail "Unexpected LUKS mapping"
    if ! mountpoint -q "$disk"; then
        install -d -m 0700 "$disk"
        mount -o nosuid,nodev,noexec "$device" "$disk"
    fi
    # Raw output avoids column padding on util-linux versions that align MAJ:MIN.
    local mounted
    mounted=$(findmnt -rn -o MAJ:MIN --mountpoint "$disk")
    [[ $mounted =~ ^[0-9]+:[0-9]+$ && $mounted == "$(lsblk -dnro MAJ:MIN "$device")" ]] ||
        fail "Unexpected mount"
    chmod 0700 "$disk"
}

initialize_secrets() {
    local private=$disk/private incoming=/run/sirius-vps name
    if [[ ! -e $store/installed ]]; then
        [[ ! -e $disk/postgres/PG_VERSION && -s $incoming/initial.sha256 ]] || fail "Missing initial transfer"
        install -d -m 0700 "$private" "$disk/postgres" "$disk/tls"
        install -d -m 0700 -o 10001 "$disk/state" "$disk/config" "$disk/ledger" "$disk/backups"
        for name in postgres-owner postgres-password postgres-runtime; do
            # The parent is root-only. Docker mounts only the required files into each service.
            openssl rand -hex 32 > "$private/$name"
            chmod 0444 "$private/$name"
        done
        openssl rand -hex 32 > "$private/backup-key"
        cat /proc/sys/kernel/random/uuid > "$disk/ledger/deletions.jsonl"
        chown 10001 "$private/backup-key" "$disk/ledger/deletions.jsonl"
        if [[ -s $incoming/server.env ]]; then
            install -o 10001 -m 0400 "$incoming/server.env" "$disk/config/server.env"
        fi
        touch "$store/installed"
    fi
    for name in postgres-owner postgres-password postgres-runtime backup-key; do
        [[ -s $private/$name ]] || fail "Restore missing secret $name"
    done
    [[ -s $disk/ledger/deletions.jsonl ]] || fail "Restore deletion ledger"
    if [[ -e $private/initial.sha256 ]]; then
        [[ -s $disk/postgres/PG_VERSION && -s $private/initial.sha256 ]] || fail "Missing PostgreSQL data. Restore from backup."
    fi
}
