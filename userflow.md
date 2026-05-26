# Reader User Flow
This document illustrates the user flow for a Chrome extension that does read aloud for text.
The main flow is that the user selects some text, asks for it to be read aloud using the extension, perhaps inputs some configuration optionally, and it reads aloud almost immediately, buffering the reading sentence by sentence.


## Main User Flow
1. User selects text 
2. User Right clicks, user moves the cursor to the extension name, then options appear as a sub-menu of the extension's name, options are:
* read aloud 
* custom read aloud
3.a Clicking the read-aloud option starts reading aloud, ahowing a media player header that appears just below the url bar at the top. Play, stop, pause, resume, speed-control, volume-control, timestamp, word-counter, 
3.b Clickinng the custom read aloud option opens a popup that allows the user to input some optional parameters, followed by a button to start reading aloud. Options are pre-filled with defaults.
4. Reading aloud starts, highlighting all the text that is being read and then extra-highlighting the current word that is beind read.
5. When the reading is done, the user can select more text to

## Reading text

### How it looks like
There are two main visual elements in software:
1. The media player that appears at the top and extends horizontally from the left to the right, just below the URL menu. It controls the sound being played.
2. The text highlighting that, visibile  before and during the read aloud.

#### Media player
The media player should centrally have a play and stop button. It should also have a volume control button. When you click on it, a slider appears vertically where you can increase the volume or decrease it.
The stop button allows the user to stop the audio being played, and this restarts audio generation When the play button is pressed again. This could be in the case that the user wants the text generation to be redone.
The times tab appears in the format HH:MM:SS/HH:MM:SS .. The right side of the slash is an estimate of the total time of the medi to be played, The left side is the time elapsed. Hh:hours and mm:minutes are only shown each if needed by the length of the time elapsed or estimated.
The speed control starts at 1x by default and goes up in 0.25 increments up to 2.5x. 
A word counter shows the total number of words that have been read till now.

#### Text Highlighting
There are three types of text highlighting:
1. The first type of highlighting is the full text highlighting, which is overlayed on the full text that is being read at the moment.
2. The second type is the Sentence Highlighting, which shows the sentence that is being read at the moment.
3. The third type is word highlighting, which shows the current word as being read at the moment.

The full settings are for the first full text highlighting to be off. It's mainly used for debugging to see what text is input to the extension for the sentence highlighting. It's supposed to be some color in low opacity (i.e., light color), and the word highlighting is expected to be in an intense color, high opacity.
In case the first highlighting is activated, it is, by default, in a different color, typically light blue, and the highlighting is typically yellow and light yellow.


## How the player starts playing immediately even for a huge chunk of text
One of the interesting things about this software is that the player will start playing the audio almost immediately, despite a text being too much to have been read all at once. This happens via buffering.
The audio will start playing only when the first three sentences have been read and audio has been produced for them. For the rest of the text, the audio is still generating on the fly and appended to the audio that is currently being played, also on the fly.
So, the steps are:
1. Generate a few sentences (currently 3, but it can be a parameter that the user can change).
2. Start playing while still generating audio for the rest of the text.
3. Any audio generated is appended to the current text that is being read. 
If any of the audio reaches its end while no text has been appended yet, a blinking text titled "Buffering" is shown in the player.


## How the "time left" is calculated
One of the interesting parts is that the software again shows the total time of the media despite it not having still generated the rest of the audio.
This is done through a heuristic as a mix of estimation and real data. The time itself keeps updating as we get more real data, so here is how it happens.
A text is always in two states:
- Either there is media generated already for it
- or it's still to be generated
The time displayed is the sum of two parts:
- an estimate time for the media that is still to be generated
- the actual time total of the media that was successfully generated till now

The time estimate for the audio to be generated is produced using the current formula: estimate_minutes_left = ( 183 wpm  * words_left ) / 2 + (current_wpm_rate * words_left ) / 2

So, the total time diplayed on the right side of the slash, is always: estimate_minutes_left + actual_minutes_passed in HH:MM:SS format.


## Managing the model
### storage
The model files are stored in the path of the current development.
### cold start
The first time we asked the extension to read text aloud, the model is naturally in cold start, meaning that it's not loaded into the memory of the device. The user should be notified about this in a pop-over menu which they can drag around and keep scrolling. The user is then notified when the model is loaded into memory, and only then can they ask the software to continue and play the text that they ordered.
### When to drop the model from the memory
After some time of inactivity, the server that is hosting the model locally should notice this and delete the model from memory (aka RAM) to save the RAM space. This keep warm time is configurable by the user.
### buffering
The behavior of buffering is as follows:
1. num_initial_sentences .. While media is being generated for this num initial sentences, the media player shows the buffering blinking text. 
2. After they are generated, media playing immediately starts while other text is being generated and automatically appended upon generation.
3. If we reach the end of the currently generated text, we again see the blinking buffering text, and playback automatically continues once new media has been generated and appended.

New media is generated for each sentence and text. A sentence is defined by a full stop or a maximum of 50 words (configurable via: sentence_delimter, max_sentence_word_count)


### time display in the media player while buffering
The time display is 2 parts, both in HH:MM:SS format. left part (from the slash) and right part (from the slash) displayed as:  HH:MM:SS / HH:MM:SS
Only seconds are shown unless the played media is > 59 second, then MM:SS format is used. If the media played is > 59 minutes, the HH:MM:SS format is used. THe same format is used for left and right parts.

The left part of the time always shows the length of the media play till now.
The red part of the time shows the estimated remaining time of the media. It is calculated as shown previously.


## Optional Parameters
# when to input them
When the user right-clicks text then clicks "custom readaloud", they are redirected to a page with the settings below. At the end of the settings page is a button "save settings" (green), or "resest to defaults" (red).

# what they are
* Current word hlighlighting: color, opacity (Can be set to None, in which case the alignment does not need to run). 
* Full Text highlighting : color, opacity (can be set to none)
* keep_warm_time: 15 minutes by default.  User can change it. Minimum of one minute.
* Player location: up or below
* num_initial_sentences: The number of initial sentences that are read before
* voice: Chosen from the set of voices available by the model
* model: The list of available models, the set of which changes immediately based on the chosen model, and the set of which is available for each model, are stored in a JSON.
* sentence_delimter: "." (Shows what is considered a sentence delimiter. Could also be a regex)
* max_sentence_word_count: 50 by default, Integer: the maximum number of words in any sentence before a new sentence begins.




