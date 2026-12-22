# Spoken system prompts

Arabic and English prompts in one voice: voicemail, queue announcements, numbers. The files are committed, so an
appliance needs no speech engine and no internet to play them.

| Folder | What |
|---|---|
| `texts/<group>.<lang>.json` | the words: `{"name": "text"}` |
| `<lang>/<group>/<name>.wav` | the audio, 16 kHz mono 16-bit; `made-from.json` beside it says what it was made from |
| `build.py` | makes the audio from the words; how to run it is at the top of the file |

Groups: `voicemail` holds the parts of FreeSWITCH's voicemail phrases, in Arabic only (English is FreeSWITCH's own);
`../lang/ar.xml` and `../lang/zc_say.lua` put them together. `system` holds what a caller hears before a call ends.
`num` holds 0 to 100 as whole recordings, because Arabic says the units before the tens ("three and twenty").

The service copies the audio to its output folder when it starts, so FreeSWITCH and pbx-control find it under
`/etc/freeswitch/zen/sounds/<lang>/<group>/<name>.wav`.

Change a word: edit the text, run `build.py`, listen, commit both. Change the voice: edit `VOICE` in `build.py` and run it;
every file is made again.

## Voice and licence

The voice is Supertonic 3 by Supertone Inc. (speaker 4). Its code is under the MIT licence. The model is under OpenRAIL-M,
which allows commercial use with the use restrictions listed in that licence. Only the recordings it made are shipped,
not the model.

The Piper voices `ar_JO-kareem` and `en_US-lessac` were not used: they come from a data set licensed for research only.

A speech recogniser checked the recordings. A native speaker should listen to the Arabic before a customer hears it,
above all words with ث, which the voice sometimes says close to س.
