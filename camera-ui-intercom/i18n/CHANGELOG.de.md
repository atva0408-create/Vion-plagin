## [0.4.0]

- Tore, Schranken und Garagentore: VION weiß, ob sie offen sind, öffnet, schließt und stoppt sie, wenn der Antrieb es erlaubt. Drei Arten zu schließen: von selbst, mit einem zweiten Relais oder mit derselben Taste. Eine einzige Taste braucht einen Kontakt, sonst könnte VION das Tor auf ein Auto schließen. Tore aus VION Home und anderen Erweiterungen arbeiten als Antrieb, der seine Position selbst meldet
- Vor dem Schließen schaut VION auf die Kamera: Ist eine Person oder ein fahrendes Auto im Bild, fragt es noch einmal nach. Schließt ein Tor trotz Befehl nicht oder steht es länger offen als erlaubt, kommt eine Benachrichtigung. Die Lichtschranken des Antriebs ersetzt VION nicht
- Ein Auto aus dem Verzeichnis öffnet das Tor einmal pro Ankunft. Bisher konnte ein im Bild geparktes Auto es immer wieder öffnen, und ein Besucher daneben galt als sein Besitzer. Die Zone, in der Autos vor dem Tor halten, lässt sich wählen, ein unbekanntes Auto lässt sich melden. Welches von zwei Autos im Bild fährt, erkennt ein VION-Server neuer als 2.6.89
- Gästepass für ein Auto: Kennzeichen, Zeit und Anzahl; mit sechsstelligem Code oder ohne
- Ein Tor braucht keine Türstation: eine Kamera, die es sieht, und ein Relais genügen
- Das Türprotokoll zeigt, wer was wann geöffnet oder geschlossen hat, wie lange es offen stand und was ohne VION geöffnet wurde — mit Schlüssel, Fernbedienung oder von innen (Kontakt nötig). Administratoren sehen es
- Der Assistent schließt Tore, liest das Protokoll, erstellt Pässe für Autos und richtet Tore nach einer Bestätigung im Chat ein

## [0.3.8]

- Der Speicher eines Sprachmodells wird freigegeben, sobald das Modell nach einigen Minuten Ruhe entladen ist; bisher konnte nach jedem Gespräch an der Tür eine Kopie im Speicher bleiben

## [0.3.7]

- Jede Anfrage an das Modell nennt die Kamera der Sprechstelle. Der Server entscheidet nach der Einstellung „Privatsphäre“ dieser Kamera, ob das Modell das Bild des Besuchers sehen darf, und zeigt die Anfrage unter „Einstellungen → Assistent → Anfragen an das Modell“ bei dieser Kamera.

## [0.3.5]

- VION fasst die Ruftöne der RV-3430 zu einem Anruf zusammen, auch wenn Geräusche einzelne Töne überdecken.

## [0.3.4]

- Wenn das Tastensignal der Rubetek RV-3430 ausbleibt, kann VION den Anruf an der Folge der Ruftöne erkennen. Die lokale Erkennung lässt sich für eine Station ohne verknüpfte Schlösser aktivieren. Der eingestellte Modus bleibt erhalten.

## [0.3.3]

- NIKA nimmt den Ruf an der Türstation an, bevor sie spricht. Bei der Übernahme wird der Ruf nur einmal angenommen. Das Abweisen an einem anderen Monitor beendet das Gespräch nicht mehr.

## [0.3.2]

- Die Stimme ist auf kleinen Lautsprechern lauter. Ein Begrenzer verhindert Übersteuerung.

## [0.3.1]

- GigaAM v3 erkennt Sprache an der Türstation. Ist NIKA beschäftigt, beträgt die Wartezeit höchstens vier Sekunden.

## [0.3.0]

- Besuche enthalten die Aufzeichnung der Türkamera. NIKA erhält die Besuchsdaten und einen 15 Minuten gültigen Link zur fertigen Datei.

## [0.2.9]

- Die Worte des Besitzers für den Besucher (in der Anrufkarte geschrieben oder vom Modell nacherzählt) gehen als Worte des Besitzers markiert an NIKAs Stimme: Ihre Prüfung der Sätze des Agenten («nichts mehr als nötig») lässt sie, wie sie geschrieben sind. Ihre Sätze der Worte des Besitzers und des Agenten werden getrennt gehalten

## [0.2.8]

- Nach einem Besuch erfährt NIKA, wie er ausging: Titel und Zusammenfassung des Besuchs für die Besitzer (wer kam und was er wollte), wer erkannt wurde und ob der Besucher etwas gesagt hat — für «NIKA, wer war da?». Das Ende selbst wartet nicht auf die Zusammenfassung

## [0.2.7]

- Der Agent kann mit NIKAs Stimme sprechen: «Stimme des Agenten: NIKA» auf dieser Seite. Ihre Sätze kommen vom NIKA-Plugin; solange sie einen nicht sagen kann (nicht verbunden, beschäftigt, Plugin fehlt), wird er mit der Stimme des Servers gesagt, und das Protokoll nennt den Grund. Ihr Modell bekommt der Agent wie jedes Modell: Einstellungen → Assistent → Plugin-Zugriff → Intercom
- Die Sätze des Agenten kommen lauter an der Sprechstelle an: angehoben bis knapp unter Vollaussteuerung (höchstens ×8). Der Besitzer hörte den Agenten an einer RV-3430 «sehr leise»
- NIKA erfährt von jedem Klingeln: Schnappschuss, wer erkannt wurde (nur für das Haus), die Streams der Kamera der Sprechstelle für ihren Fernseher, wer abgenommen hat und wie der Besuch endete. Ein Code ohne Klingeln wird nicht gesendet
- Die Zusammenfassung eines Besuchs für die Besitzer fragt das Modell ohne den Namen, unter dem der Haushalt den Besucher kennt (Verzeichnis, Faces); der Titel nennt ihn danach. Bisher stand der Name eines am Gesicht Erkannten in dieser Anfrage

## [0.2.6]

- Der Assistent hört den Besucher an einer Sprechstelle mit Schmalbandton (RTSP oder SIP, 8 kHz): Äußerungen werden nach der Lautstärke über dem Grundrauschen erkannt statt mit silero, das im Ton einer RV-3430 ein Wort aus einem ganzen Satz und nichts von einem Besucher fand, während die Erkennung beides las. Der Erkennung werden höchstens 15 s auf einmal gegeben: ein Satz von 38 s brachte sie samt der ganzen Erweiterung zum Absturz

## [0.2.5]

- Der Assistent hält den Sprechkanal der Sprechstelle von vor seiner Begrüßung bis zum Ende des Gesprächs offen, mit Stille zwischen seinen Sätzen. Eine Sprechstelle, die einen für jeden Satz geöffneten Kanal als unbeantworteten Anruf nahm (eine RV-3430 über yoosee://), rief weiter an: ihre Töne über der leisen Stimme des Assistenten, und die Worte des Besuchers erreichten ihn nie

## [0.2.4]

- Ein Besuch im Archiv nennt, wer kam, wenn nur die Gesichter von VION die Person kennen: Er zeigte «Unbekannter Besucher», obwohl die Kamera der Sprechstelle das Gesicht erkannt hatte. Der Name wird nach dem Ende des Anrufs geschrieben und ist nur für die Bewohner sichtbar

## [0.2.3]

- Der Türassistent sagt einem Besucher nie, wie der Haushalt ihn eingetragen hat: ein aus dem Verzeichnis bekanntes Gesicht oder Kennzeichen wird höflich ohne Namen begrüßt, das Modell des Assistenten erfährt nur, dass der Besucher bekannt ist, und beim Öffnen heißt es «Ich öffne.». Den Namen sehen nur die Bewohner, im Anruf und in der Benachrichtigung
- Ein Besucher, der dicht an der Sprechstelle steht, gilt nicht mehr als «geklingelt und weggelaufen»: außer einer erkannten Person zählen jedes Gesicht (auch ein unbekanntes) und ein noch laufendes Ereignis der Kamera der Sprechstelle als jemand vor der Tür. Eine RV-3430 zeigte jemanden frontal an ihrer Taste, während ihr Personendetektor niemanden fand, und der Assistent legte auf
- Ein Anruf und seine Benachrichtigung nennen ein Gesicht, das VION kennt (Gesichter), wenn das Personenverzeichnis der Sprechanlage niemanden dafür hat

## [0.2.2]

- Ein Sprachmodell des Türassistenten wird nicht mehr entladen, während damit ein Satz gesprochen oder erkannt wird, und die Objekte einer Erkennung bleiben bis zu ihrem Ende erhalten
- Die Sprachaktivitätserkennung, mit der der Assistent zuhört, wird zwischen zwei Sätzen zurückgesetzt, bevor die Samplezähler von sherpa-onnx überlaufen (2^31 Samples, 37 Stunden), wie in VOICE 0.5.5

## [0.2.1]

- Der Name wird VION geschrieben

## [0.2.0]

- Rechte pro Kamera: ein auf einige Kameras beschränkter Benutzer (Einstellungen → Benutzer) nutzt die Panels dieser Kameras — ihre Anrufe, Türen, Besuche, Gastcodes und Anweisungen — und nichts von den anderen; einen Anruf annehmen oder mit einem Besucher sprechen geht nur mit dem Recht zu sprechen. Vorher sperrte der Server einen solchen Benutzer aus der ganzen Gegensprechanlage aus, auch aus den Panels seiner eigenen Kameras. Jede Meldung zu einem Panel nennt seine Kamera, damit der Server nur die benachrichtigt, die sie sehen. Braucht VION 2.6.15

## [0.1.0]

- Erste Version: Anrufe von Türstationen in die Weboberfläche und auf die Telefone (wer zuerst antwortet, bekommt das Gespräch), der Tür-Agent, der nach den Aufträgen des Besitzers mit Besuchern spricht, Modi des Hauses, Öffnen durch eine Person, eine Regel des Personenverzeichnisses, einen Gästecode oder einen Auftrag, mit Türprotokoll, das Besucherarchiv mit Filtern und Suche, die Werkzeuge des Assistenten. Türstationen: RUBITEK (Action URL oder SIP direkt über IP), Dahua, Hikvision, jede Station, die eine Adresse aufruft, jede Kamera mit Klingel; neue Modelle aus dem Katalog
