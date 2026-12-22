# Who hears whom: listen, whisper and barge

`lab.py` runs the real `services/pbx-control` code against a throwaway FreeSWITCH. The phones are synthetic: each plays its
own tone and records only what it hears, so the recordings prove who heard whom (customer 400 Hz, agent 700 Hz,
supervisor 1300 Hz). Never point it at a server that carries calls.

What it checks: listen, whisper, barge and back; the beeps to the agent; silence during a payment pause; the session
ending with the agent; refusals (own call, no phone, agent not on the call); finding sessions again after a restart.

## Run it

1. Start a FreeSWITCH 1.11 with `freeswitch.xml` as its whole configuration. Its folder is `/lab`; the event socket listens on
   `127.0.0.1:18021`. For example, with an image that has FreeSWITCH:

   ```
   mkdir -p /tmp/lab/conf /tmp/lab/rec && chmod 777 /tmp/lab/rec
   cp freeswitch.xml /tmp/lab/conf/
   docker run --rm --network host -v /tmp/lab:/lab <image> freeswitch -nonat -nf -nc -conf /lab/conf -log /tmp -db /tmp -run /tmp
   ```

2. In a Python environment with the packages that `services/pbx-control/Dockerfile` installs:

   ```
   python lab.py --rec /tmp/lab/rec                                    # desk phones on a queue call
   python lab.py --rec /tmp/lab/rec --outbound                         # the agent called the customer
   python lab.py --rec /tmp/lab/rec --supervisor 2002                  # supervisor on a browser phone (Opus)
   python lab.py --rec /tmp/lab/rec --agent 1003 --supervisor 2001     # agent on a browser phone
   python lab.py --rec /tmp/lab/rec --agent 1003 --supervisor 2002     # both
   python lab.py --rec /tmp/lab/rec --agent 1004                       # agent with two phones, one answers
   python lab.py --rec /tmp/lab/rec --agent 1004 --supervisor 2004     # the supervisor has two phones as well
   ```

Each run takes under a minute and ends with `OK`, or with the tone that was heard where it should not be.
