## [1.8.0]

- Tells what people do: fighting, climbing, smoking, eating or drinking, waving. Turned on for a camera under Plugins → Modules with VION 2.6.89 or later. The model (195 MB, OpenVINO 98 MB) is downloaded and loaded with the first person such a camera sees; without these modules on, nothing is loaded. On a processor it takes about 0.4 s a look and 400–500 MB of memory.

## [1.7.14]

- Two more object models to choose from, d-fine-n-640 and d-fine-s-640. On our own recorder's cameras d-fine-n-640 saw a person in 92 % of the pictures with one, yolo-v9-c-320 in 67 % and yolo-v9-s-320 in 50 %. It hardly ever took the date in the picture for a vehicle, which both of those did in nearly every one. It may report somebody who is not there more often: raise the confidence of the camera then. The default model stays as it is: choose the new one for a camera under Plugins → Detection → Object → Sensor settings → Model.

## [1.7.12]

- The shared ML code is VION's own vion-ml 1.3.0, installed from VION's package index: the fixes made to it (forgetting a module's old version, «Reset») now reach the installation; nothing of it comes from the author's packages on pypi.org any more

## [1.7.11]

- Pictures are opened as JPEG, PNG or WebP only: a face photo or a picture for a search in another format is refused, and the decoders of other formats are never reached
- Pillow 13.0.0: the known vulnerabilities of 12.3.0 are fixed
- Changing the execution provider or downloading the models again also reloads the face landmark model: it went on with the old setting until the plugin restarted

## [1.7.10]

- The name is written VION

## [1.7.9]

- A model file that came back as a web page (the sign-in page of a hotel or train Wi-Fi) or cut short is no longer saved, and one saved before is downloaded again: the model failed to load at every start
- A classifier version given out no more (a newer version of its question) is unloaded instead of staying in memory with every new version

## [1.7.8]

- A question module asked of a class a module adds (a store module's bicycle) runs on its boxes: only person, vehicle and animal boxes were sent to the classifier, and a detector's own case of a class («Bicycle») did not match the question's

## [1.7.7]

- Detections on the GPU no longer go wrong and no longer lose the GPU when two calls of one model run at once: each call of a model took a CUDA stream of its own and one call's buffers were used by the other — boxes off by hundreds of pixels, and in the end «CUDA failure 700/716» in a Conv (the GPU was lost three times in one day on the test machine). Every call of a model now runs on one stream: 0 wrong answers in 34,000 calls, as fast as before

## [1.7.6]

- A GPU lost for the process names the model of the failing call and how many calls ran at that moment («на модели yolo-v9-s-320, вызовов одновременно: 2»): two faults on the test machine in one day said nothing of what ran into them

## [1.7.5]

- A GPU lost for the process restarts the plugin: after a CUDA fault (NVIDIA Xid 31, «CUDA failure 700: an illegal memory access») every model call failed the same way until a restart by hand, 3.5 hours without detection and search index on the test machine. The first call that loses the GPU (CUDA errors 700, 714-719) now says so and ends the process, which the server starts again. A GPU that fails 3 times within an hour sends the models to the CPU instead of restarting the plugin for good
- A model the GPU has no memory for is said as such («не хватило памяти видеокарты», per model), not as missing CUDA libraries

## [1.7.4]

- The outline of a thing marked on a picture, for VION NVR 0.23.0's «when did it go, who carried it off» (`outlineMarked`): SAM 2.1 Hiera tiny (155 MB from the models mirror) outlines what a box or a point on a picture shows. It loads with the first question and leaves memory after five minutes without one. Always on the processor, whatever the plugin's device: a quarter of the cores (two at least), one picture at a time, 3-5 s a picture on the bench, about 0.6 GB while loaded. While it loads the answer says so; a picture that cannot be read gets no outline and the others are outlined. Never in the background

## [1.7.3]

- At its start the plugin no longer writes «Не удалось предзагрузить модели CLIP:» with nothing after it: a failure of the translator of the search words is told as its own, and an error without text is named by its kind

## [1.7.2]

- «Outline the object» finds a person lying on the bed: the picture try-out takes the threshold it is asked for (the outline asks for 0.25 and shows each one's percentage); other try-outs keep the plugin's own

## [1.7.1]

- Search in the picture: a picture that cannot be read (a card cut short on a full disk or at a stop, an empty file) has no boxes and the others are looked at; it failed the whole call, and VION NVR ended the search of all the events found

## [1.7.0]

- The search by description understands the platform's language: CLIP ViT-B/32, the default model, knows English only, and a query in Russian found nothing. A query is put into English by opus-mt (≈110 MB, 0.2-0.3 s a query) from Russian whenever it has Cyrillic, whatever the platform speaks, else from the language of the platform the search comes from (German); the multilingual SigLIP gets the query as it is. The Russian translator is loaded at start with an English CLIP, another one when first needed (the search goes as typed while it loads, at most 15 s). Needs VION NVR 0.19.0 for the platform's language
- Words found in pictures: VION's recordings ask where the thing searched for by description is in the picture of each event found («красная сумка», «человек с велосипедом»), and show the find. The query is put into English the same way, OWL-ViT B/32 boxes the thing, a find comes with its crop. The model (≈600 MB) downloads and loads in the background when first asked for — meanwhile the answer says it loads, a failed load is said to the next call — and leaves memory after five minutes without a search; a picture takes 1-4 s on a processor. Needs VION NVR 0.19.0
## [1.6.0]

- Posture of people: with «Поза людей» on, the attribute sensor («VION: признаки») tells of every person a camera sees whether they stand, sit or lie, and the event gets it as the attribute «поза» («поза: лежит»). Turn it on in VION: Extensions → Modules → «Поза людей», or in the settings of the camera's attribute sensor. Its model (RTMPose-t) loads with the first person such a camera sees, never at start. Too little of a person seen, or a person bent over, says nothing.
- A pose model that loads but fails on the crops is dropped and reported to VION as not working, with the reason, and loaded again after ten minutes; it no longer looks as if it analysed
- Needs VION 2.4.2 or newer: older VION kept one answer per person in a frame and in a stay, so the posture would have pushed the trained questions' answers out and lost a change of posture
- A person the picture cuts (VION 2.4.2 says so) is said standing or nothing, never sitting or lying: the model makes the hidden legs up; on the bench 5 of the 6 wrong answers of a morning were such people

## [1.5.2]

- A model a sensor has not loaded yet is reported to VION as waiting to be loaded when first needed (Re-ID with the first person a camera sees) or as failed, with the reason: VION shows the first as connected and only the second as not working.
- A module version gone back to, or a fixed one, is loaded at once also for a camera that fell back to the standard model, not with its next frame with motion.

## [1.5.1]

- A failed module update keeps the working detector. Overlapping updates build one replacement, obsolete loads are discarded, and a successful swap refreshes the camera's input size.
- A model load that completes after shutdown or a provider change cannot reactivate the old session.
- The plugin tells VION which version of a module it loaded and which it could not: the module card names a version that did not load, and an update keeps the version that worked as the way back. A camera whose module version does not load after a restart works on the standard model until the module loads. An update or a rollback of a module is loaded at once, without the ten-minute pause after a failed load.

## [1.5.0]

- People who look alike can be found across cameras, together with VION NVR 0.12.0: choose this plugin for a camera in its settings → Plugins → Sensor Types → Person Re-ID. It keeps what a person's clothes and build look like, not who they are. Its model loads with the first person such a camera sees, never at start
- A search by picture finds the biggest person in the picture and cuts them out first, the way the server cuts the people out of the frames
- Segmentation: the plugin outlines people, vehicles and animals, on its page and for the server; this model too loads only when it is first needed
- Needs VION 2.4.0 or newer: adding the plugin to a camera leaves Person Re-ID off there

## [1.4.6]

- A module version given out no more is unloaded, and an updated module of the store is loaded again: both stopped with an error since 1.4.4

## [1.4.5]

- Training modules from VION Cloud: the detector of an object module (for example "bicycle") works next to the camera's own detector on the cameras chosen for it in VION, and the classifiers of question modules work only on their cameras; a module version given out no more is unloaded

## [1.4.4]

- Detector modules from the VION store: a module installed on the Modules tab of the store appears among the object models of this plugin and is used like them; an updated module is loaded again

## [1.4.3]

- Object detection gets frames of the size the chosen model expects: it was given 320×320 whatever the model, and switching the model could stop and start the detector twice

## [1.4.2]

- The description, settings and release notes of the plugin are now available in English, Russian and German and follow the language of the interface

## [1.4.1]

- Compatibility update for the current VION version

## [1.4.0]

- **Models trained by VION.** When VION Cloud has published a detector that was trained further on the footage you reviewed, the object model setting "Default" switches to it by itself, without a restart. Your own categories from the "Training" editor (for example "bicycle") come with the model. A model that fails to load does not leave the camera without object detection: the standard model keeps working.
- **Object attributes.** A new classifier, "VION: признаки" (attributes): trained classifiers answer questions such as "person · with a bag" (yes / no), and the answer is stored in the event as an attribute. VION switches it on by itself on the cameras where this plugin detects objects.

## [1.3.0]

- **Search in Russian.** A new search model, the multilingual SigLIP: queries in the AI search of the recordings can be written in Russian (and about 100 other languages) without translating them. Select the model in the plugin setting "CLIP Model (Images)"; after changing the model, press "Reindex search".
- The CLIP models in the settings now carry labels that show which ones understand English queries only

## [1.2.15]

- Requires VION 2.2.5 or newer
- **After the update, select this plugin as "Face Recognition" for each camera** (camera settings, "Plugins", "Detections"). Until then faces are detected but not named. The plugin downloads its new face models on the first start.
- **Face recognition is now a sensor of its own and straightens the face before recognizing it.** It recognizes far more people, and a face seen from the side or steeply from above gets no name instead of a wrong one. The recognition model is set once for the whole plugin; VION processes the saved pictures of people again by itself.
- Compatibility update for the current VION version

## [1.2.14]

- Compatibility update for the current VION version

## [1.2.13]

- **TensorRT is ready faster after a model or plugin update.** The measurements from the previous preparation are kept and reused.
- **When the TensorRT libraries are missing, the log now names the right Docker image.** With 'tensorrt' selected, it points to the VION image with NVIDIA support (TensorRT), which contains them.
- Minor fixes

## [1.2.12]

- **When CUDA cannot be loaded, the log now says which Docker image fits.** This plugin needs the CUDA 13 libraries: the VION image with NVIDIA support (CUDA) and NVIDIA driver 580 or newer on the host. On a system with CUDA 12, use the VION image with NVIDIA support (CUDA 12) together with the ONNX Legacy plugin.

## [1.2.11]

- **License plates are read again.** Every reading was rated as unreadable and discarded before it reached an event, whatever the camera saw. If you lowered the reading confidence in the camera settings to work around this, set it back.

## [1.2.9]

- A second CLIP model is available for the semantic search, and the model is now a single plugin setting instead of a choice per camera. After switching, the recordings view offers to reindex the existing events so that older footage stays searchable.
- Object detection follows the confidence values per type (person, vehicle, animal) from the camera settings

## [1.2.8]

- The confidence thresholds have been removed from the plugin settings. Object, face and license plate detection now use the values from the camera's detection settings, so they are set in one place and a change takes effect right away.
- The plugin reports which model it has loaded and which device it runs on, so VION can show this in the camera metrics

## [1.2.6]

- Compatibility update for the current VION version

## [1.2.5]

- **The recommended face detection model has changed.** Behind the "Default" option there is now a stronger model: on test footage it finds a face in 82% of the frames where the previous one managed 30%, and it no longer mistakes the back of a head for a face. Your current selection stays untouched. New installations get it right away; on an existing one, choose "Default" in the model list or use "Reset settings". A face check then takes about twice the computing effort and only runs when a person was seen.

## [1.2.4]

- **A "Reset settings" button in every settings section.** One click puts all values of that section back to the defaults, models included.
- **A new "Default" choice in every model list.** It follows the recommended model for the task, so plugin updates can improve the choice automatically. Selecting a specific model still fixes it. Existing setups keep their current selection.
- **Five new face detection models.** Small and medium sizes plus 640 px variants of every size (t, s, m). The 640 px models catch small and distant faces that the 320 px default misses, at a higher computing cost. The default model stays unchanged.

## [1.2.3]

- The plugin moved to CUDA 13. The RTX 50 series is now supported natively. Your system needs CUDA 13, cuDNN 9 for CUDA 13 and NVIDIA driver 580 or newer.
- NVIDIA graphics cards before the GTX 1650 (Maxwell, Pascal, Volta) lost GPU support with CUDA 13. On those cards use the new sibling plugin "ONNX Legacy": it stays on CUDA 12 and keeps them working on the GPU. It is also the right choice if you want to keep an installed CUDA 12. The log points to it when detection on the GPU fails.

## [1.2.2]

- Fixed license plate detection failing whenever exactly one plate was in the image: the log showed a license plate detection error and the plate was not read. Two or more plates worked.

## [1.2.1]

- CUDA works again on Linux and Windows. The fix from 1.2.0 was undone shortly before the release, so detection stayed on the processor no matter what the "Execution Provider" setting said.
- When the selected provider is missing from the installation, the log now says so; before, the plugin quietly ran on the processor

## [1.2.0]

- Models for the processor load faster after the first start. The prepared model is kept on disk and reused instead of being rebuilt on every plugin start.
- Fixed the "Re-download Models" button doing nothing: pressing it only produced an error in the log
- CUDA works again. On Linux, detection often stayed on the processor no matter what the "Execution Provider" setting said.
- Compatibility update for the current VION version
- Requires VION 2.0.23 or newer

## [1.1.5]

- Downloaded models are no longer included in backups
- Compatibility update for the current VION version

## [1.1.4]

- Internal improvements

## [1.1.3]

- Compatibility update for the current VION version

## [1.1.2]

- Bug fixes and improvements

## [1.1.1]

- The CoreML option was removed from the "Execution Provider" setting; 'auto' now selects CUDA on Linux and Windows (x86_64) and the processor otherwise
- CUDA is tuned for faster detection
- A model that fails to load is now reported in the log and tried again on the next request; when one model fails, the others still load
- Compatibility update for the current VION version

## [1.1.0]

- Compatibility update for the current VION version

## [1.0.4]

- Compatibility update for the current VION version

## [1.0.3]

- Bug fixes and improvements

## [1.0.2]

- Bug fixes and improvements

## [1.0.1]

- Bug fixes and improvements

## [1.0.0]

- First release
