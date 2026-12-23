# How many calls one server carries

For the person who chooses or sets up a server. Measured on 22 December 2026 with `tests/load/` (build plan phase 5).

## Sizes

One call here is a call between two phones, or between a phone and an outside line. A caller in a menu, a queue
or voicemail takes about half of that.

| Size | Calls at once | Audio ports to open | Set it with |
|------|---------------|---------------------|-------------|
| small (default) | 40 | UDP 16384-16584 | `size.py small` |
| medium | 100 | UDP 16384-16883 | `size.py medium` |
| large | 200 | UDP 16384-17383 | `size.py large` |

All three were tested on **one machine only**: a cloud server with 4 cores (Intel Xeon, 2.3 GHz) and 15.7 GB of
memory. A server with fewer or slower cores, or with other work on it, carries less. **Before you promise a size
on another kind of server, run the load test there** (below).

The figures do not include AI: speech to text, AI agents and live coaching need their own processor time, or a
service outside this server. They also leave out encrypted calls from browsers and the phone apps, calls whose two
sides use different codecs, and video. Those cost more for each call and have not been measured.

## Setting the size

```sh
cd /opt/zenconnect/stack            # or the folder with docker-compose.yml
python3 size.py show                # what the settings allow now
python3 size.py medium              # writes .env and prints the next steps
```

1. Open the printed port range in every firewall between the server and the phones and carriers. A closed port is
   a call that connects without sound.
2. Replace the service at a moment without calls, as `size.py` prints it: `zenctl rollout rtpengine`.

`size.py --calls 350` prepares other numbers, up to 720. That only makes room: whether the server keeps up, the load
test has to show. The settings stay in `.env`, so updates and backups keep them.

What ran out first in the tests, in this order:

1. **Audio ports.** Each phone or line in a call takes two, so a call between two phones takes four. The default range
   has 201 ports: 50 of 60 calls got through, the other 10 were refused with "No audio channel available" (before
   this version they connected without sound).
2. **FreeSWITCH's memory.** Its limit was 384 MB, which 400 calls used up; the whole phone system stopped. It is now
   1 GB (`FREESWITCH_MEM_LIMIT`). 250 calls take 265 MB, 200 recorded ones 293 MB.
3. **The processor**, at about 300 calls on the 4-core machine.

## What was measured

Calls between two phones, G.711, sound in both directions for the whole call. "Passed" means: every call connected,
95% within a second, at least 97% of the sound packets arrived in both directions, and a quality score (MOS) of 4 or
better. The test's own phones ran on the same machine, so the processor figures include them.

| Calls at once | Recorded | Result | Processor of the machine | FreeSWITCH | RTPEngine | Audio ports |
|---|---|---|---|---|---|---|
| 45 | no | passed | 32% | 0.33 cores, 124 MB | 0.21 cores | 180 |
| 100 | no | passed | 46-49% | 0.7 cores, 130 MB | 0.4 cores | 400 |
| 200 | no | passed | 65% | 1.1 cores, 210 MB | 0.6 cores | 800 |
| 250 | no | passed | 81% | 1.3 cores, 265 MB | 0.7 cores | not read |
| 300 | no | **failed**: 1 call lost too much sound | 83% | 1.5 cores, 299 MB | 0.8 cores | not read |
| 100 | yes | passed | 56% | 0.9 cores, 166 MB | 0.4 cores | 406 |
| 200 | yes | passed | 78% | 1.4 cores, 293 MB | 0.6 cores | 806 |

Callers connected to the system itself (one phone each, as in a menu or a queue): 300 passed at 65% and 450 at 77% of
the processor.

The large size stops at 200, not at the 250 that passed, because recording is included and a server needs room for
busy minutes, updates and backups. The alert "server busy" comes at a sustained high load (docs/ops/alerts.md).

**Open consoles** (each with its live connection and a page of data every 10 seconds), while 100 callers were connected:

| Consoles | Result | Answer (95% within) | Live events (95% within) | Database connections |
|---|---|---|---|---|
| 500 | passed | 0.12 s | 0.09 s | 56 of 180 |
| 1,000 | passed | 0.16 s | 0.12 s | 55 of 180 |

A sign-in takes about 210 bytes of session memory, so the 128 MB kept for sign-ins are not a limit in practice. The
consoles shared one sign-in in the test, because sign-ins are limited per minute.

The calls and consoles were measured with test images: the same programs and settings as the release, but built on a
different Linux base. Both tests have become stricter since: the versions used here could pass a level although the
call program had failed or a console never got its first view. So repeat them once, with the release's own images, before you
rely on these figures or publish the sizes to customers.

## Measuring another server

Only on a server without real users: the test makes hundreds of calls and restarts nothing, but fills the processor.
It refuses to start while calls are up.

```sh
export LOAD_TEST_ISOLATED=yes
python3 tests/load/calls.py --levels 50,100,200 --rate 20             # between two phones
python3 tests/load/calls.py --levels 100,200 --rate 20 --recorded     # the same, every call recorded
python3 tests/load/calls.py --levels 200,400 --rate 20 --pattern echo # callers in menus and queues
python3 tests/load/console.py --levels 200,500 --calls 100            # open consoles
```

Set the size first (`size.py --calls N`), or the audio ports end the test. Each run writes a `report.json` that names
the machine. Take the highest level that passed, and leave a fifth of it as reserve.

## While it runs

**System > Capacity** shows calls, audio ports, processor and memory over the last hour to a year. The alerts
`audio_ports_low`, `server_busy` and `memory_low` come before calls fail.
