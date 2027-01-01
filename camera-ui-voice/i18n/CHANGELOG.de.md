## [0.5.7]

- Der Speicher eines Sprachmodells wird freigegeben, sobald das Modell nach einigen Minuten Ruhe entladen ist. Bisher blieb er belegt, bis der Prozess von selbst aufräumte: Nach einem Tag Zuhören konnte VOICE 3 GB halten und den ganzen Rekorder bremsen

## [0.5.6]

- Jede Anfrage an das Modell nennt ihre Kamera. Der Server entscheidet nach der Einstellung „Privatsphäre“ dieser Kamera, ob das Modell das Bild der Person an der Tür sehen darf, und zeigt die Anfrage unter „Einstellungen → Assistent → Anfragen an das Modell“ bei dieser Kamera.

## [0.5.5]

- VOICE stürzt nach 37 Stunden ununterbrochenen Lauschens auf «ВиОН» nicht mehr ab: die Sprachaktivitätserkennung von sherpa-onnx zählte die Samples in einer Zahl, die bei 2^31 überläuft (37 h 17 min bei 16 kHz). Jetzt wird sie etwa alle 18 Stunden zwischen zwei Sätzen zurückgesetzt
- Ein Sprachmodell wird nicht mehr entladen, während damit ein Satz gesprochen oder erkannt wird

## [0.5.4]

- Der Name wird VION geschrieben

## [0.5.3]

- VION erfährt, ob jeder Kameralautsprecher eine Benachrichtigung gesprochen hat: ausgeschaltet, Ruhezeiten von VOICE, zu langer Text, kein Sprechkanal, belegt oder fehlgeschlagen wird zurückgemeldet, und VION 2.6.5 schickt die Benachrichtigung anders
- Jeder Lautsprecher wird mit seiner Kamera gelistet: VION 2.6.5 sagt die Benachrichtigung auf dem Lautsprecher der Kamera, um die es geht, wenn ihr Weg die Kameralautsprecher nennt

## [0.5.2]

- Beim Start sagt VOICE nicht mehr, dass eine Kamera nicht sprechen kann, bevor der Server ihren Stream geprüft hat: der Sprechkanal ist erst danach bekannt, eine Weile nach einem Neustart. Die Bildschirmzeit schaltete sich dann sofort ein, die Warnung «cannot speak here» stand aber unerklärt im Protokoll. Für eine Kamera, deren Stream keinen Sprechkanal hat, warnt VOICE weiterhin

## [0.5.1]

- Nach einer Erinnerung antwortet VOICE nur noch auf eine Frage: ein Geräusch, ein Spiel oder Worte an jemand anderen, die das Mikrofon aufgenommen hat («с», «мм», «лес а дальше»), beantwortet es nicht mehr bis zu dreimal mit «spielen darfst du morgen um 07:30»

## [0.5.0]

- VOICE führt ein Tagebuch jedes Tages: wann das Kind sich hinsetzte und aufstand, die Pausen dazwischen, die Erinnerungen und die, nach denen das Kind weitermachte oder die Eltern Bescheid bekamen. Der Assistent (und Alice über ihn) sagt für jeden der letzten 30 Tage, wie lange das Kind spielte, wie oft und wie lange es Pause machte und wann und wie oft es die Regeln brach (voice_report). Für Tage vor dieser Version sind nur die Minuten bekannt
- Das Tagebuch sagt, was VOICE nicht sah: während die Kamera offline, das Szenario aus oder VOICE nicht lief, ist die Zeit "nicht beobachtet", nicht "nicht gespielt", und eine Sitzung endet, wo das Kind zuletzt gesehen wurde (eine Sitzung über zwei Tage aus wurde als 2930 Minuten geführt). Eine Erinnerung, die VOICE nicht sagen konnte, gilt nicht als übergangen, und die Eltern gelten nur als benachrichtigt, wenn die Mitteilung rausging. Eine Pause gilt als ganz, wie die Regel sie wertete (Ruhe über mehrere Abwesenheiten addiert)
- Eine Pause der Blicke (Szenario aus, VOICE oder der Server aus) setzt die Sitzung und ihre Minute nicht mehr fort: sie gilt wie eine blinde Kamera

## [0.4.0]

- Macht das Kind nach drei Erinnerungen weiter, öffnet die Mitteilung an die Eltern ein Ereignis in den Aufnahmen der Kamera (mit den übergangenen Erinnerungen, ab der ersten) mit seinem Video. Braucht VION NVR 0.14.0; ohne ihn kommt die Mitteilung wie bisher
- Die Mitteilung geht sicher, sobald VOICE dem Kind gesagt hat «Ich habe deinen Eltern Bescheid gegeben», auch wenn das Kind gleich danach weggeht; jede Mitteilung steht im Protokoll, gesendet oder nicht und warum
- Schlafenszeit und Tageslimit fangen ihre Erinnerungen nicht mehr von vorn an, wenn das Kind weniger als 15 Minuten nicht zu sehen ist

## [0.3.0]

- VOICE beim Namen rufen: Ist für ein Kind „Antworten, wenn gerufen“ an, sagt es jederzeit «VION» und eine Frage, und VOICE antwortet. Das Mikrofon der Kamera bleibt dafür offen; die Sprache wird auf dem Server erkannt, nichts wird gespeichert, und was das Kind beim Rufen sagt, geht nicht an den Assistenten. Ein Wort, das nur wie der Name klingt („Leon“ in einem Spiel), ruft nur zusammen mit einer Frage nach der Zeit. Mit mehreren Kindern an der Kamera wird jedes am Computer beantwortet. Vorerst nur auf Russisch; standardmäßig aus
- Antworten in Minuten: „noch 5 Minuten Pause“, „du kannst spielen, noch 20 Minuten bis zur Pause“, „weniger als eine Minute“; zu früh zurück, dieselben Minuten wie in der Erinnerung; ist die Pause am Computer fällig, die ganze Pause. Der nächste Morgen bleibt eine Uhrzeit („morgen um 07:30“)
- Die Pause wird zusammengezählt: zu früh zurück und wieder weg, nimmt das Kind nur noch den Rest; Erinnerung, Zustand und Antwort nennen, was bleibt
- Behoben: nach dem Tageslimit sagte VOICE in Moskau „morgen um 03:00“ (Mitternacht UTC) statt 00:00

## [0.2.1]

- Ausstehende Sätze, Erinnerungen und Zuhören werden beim Entfernen einer Kamera, Deaktivieren eines Szenarios, Gewähren zusätzlicher Zeit und Beenden von VOICE abgebrochen. Verspätete Antworten öffnen die Kamera nicht erneut.
- Gleichmäßiger RTP-Versand nach Timer-Verzögerungen, Schließen fehlerhafter und noch startender Audiokanäle, begrenzte Warteschlange.
- Fehlerbehandlung für Sprachaktivität und Assistenten, Prüfung von Satzlänge, Zeitverlängerungen und gespeichertem Zustand. Einheitliche Endzeit einer unterbrochenen Pause in Erinnerungen und Antworten.

## [0.2.0]

- Mit installierter Gegensprechanlage: ein Klingeln an einer Türstation wird auf den Lautsprechern für Benachrichtigungen angesagt („Klingeln: Tor“), über die Warteschlange, die Grenzen und die Ruhezeiten von VOICE
- Die Kameras der Türstationen sind keine Lautsprecher von VOICE mehr: dort spricht der Tür-Agent

## [0.1.1]

- Sprach-Engine, Lautsprecher, Zuhören und das Laden der Modelle liegen jetzt im gemeinsamen Paket `packages/vion-speech`, das auch die Gegensprechanlage nutzt. An dem, was VOICE tut, ändert sich nichts

## [0.1.0]

- Erste Version: Bildschirmzeit mit Pausen, Tageslimit und Schlafenszeit, Antworten auf Fragen des Kindes, „Wer ist an der Tür“, Sätze aus dem Chat, aus Automationen und Benachrichtigungen. Sprache wird auf dem Server erzeugt und erkannt. Einrichtung an der Kamera, auf der Seite der Erweiterung oder mit Worten im Assistenten-Chat
