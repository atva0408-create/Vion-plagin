## [0.5.0]

- NIKA beantwortet Fragen zu Kameras und Archiv: „Wer war heute Nachmittag am Gartentor?“ VION sieht selbst in den Aufnahmen nach und antwortet kurz. NIKA weiß auch, ob die Überwachung an ist und welche Automatisierungen es gibt.
- NIKA kann die Überwachung einschalten, eine Kamera aufnehmen, Benachrichtigungen zeitweise ausschalten und eine Automatisierung starten. Jeder dieser Befehle ist aus, bis der Administrator ihn ankreuzt.
- Die Überwachung geht nur nach einer Bestätigung in VION aus, bei jeder Einstellung. Benachrichtigungen und Automatisierungen werden wie Bildschirmzeit bestätigt.
- NIKA ist über das per Code verbundene VION Home erreichbar: „NIKA verbinden → Über VION Home“. Ihre Adresse wird nicht gebraucht, und sie darf in einem anderen Netz als VION sein.
- Dafür braucht es einen aktuellen VION-Server. Ein älterer sagt, dass er aktualisiert werden muss.

## [0.4.2]

- NIKA kündigt jeden Türruf nur einmal an. Ist sie nicht verbunden, kommt die Meldung über einen anderen Kanal.

## [0.4.1]

- Neue Lesebefehle sind auch bei älteren Einstellungen verfügbar. Weitere Befehle brauchen eine Freigabe. NIKA liest keine Wartungshinweise des Servers mehr vor.

## [0.4.0]

- NIKA kann die Besuchsliste, Details und einen zeitlich begrenzten Link zur Aufzeichnung abrufen.

## [0.3.1]

- Eine Anfrage an NIKAs Modell sagt, wofür sie ist (`purpose`: Zug des Türagenten, nacherzählte Worte des Besitzers, Zusammenfassung des Besuchs, beschriebenes Bild oder anderes), damit ihre Türregel nur die Züge des Agenten betrifft; ihre Stimme bekommt die Worte des Besitzers als solche (DOOR.md 3, 4)

## [0.3.0]

- NIKA an der Tür (DOOR.md): Eine NIKA, deren Hello sagt, dass sie `llm` bedient, gibt ihr Modell an VIONs Assistenten — der Türagent der Gegensprechanlage kann damit denken; eine, die `tts` bedient, gibt ihre Stimme für die Sätze des Agenten an einer Sprechstelle. Ihr Modell bekommt die Anfrage, wie sie ist — ohne ihr Gedächtnis, ihren Charakter und ihr Zuhause, nichts wird gespeichert
- Jedes Klingeln an einer Sprechstelle erreicht sie mit Schnappschuss, wer erkannt wurde (für das Haus), den Streams der Kamera der Sprechstelle für einen Fernseher, wer abgenommen hat und wie es endete
- Zwei Prüfungen auf dieser Seite: «NIKAs Modell fragen» (ihre Antwort und deren Dauer) und «NIKAs Stimme testen» (wie lang der Ton ist und wie lange es gedauert hat)

## [0.2.0]

- Aufsicht: NIKA kann VION bitten, mit einer Kamera auf ein Kind zu achten — was es macht, ob es schläft, ob das Zimmer aufgeräumt ist — nach Zeitplan oder sofort, und erfährt, wenn sich die Antwort ändert oder ein Alarm ausgelöst wird. Lesen und «jetzt nachsehen» gehen sofort; Anlegen, Ändern und Löschen einer Aufgabe warten auf die Erlaubnis eines Elternteils, wie zusätzliche Bildschirmzeit. Braucht VION 2.7.0 oder neuer; auf einem älteren Server antworten die Befehle, dass der Server aktualisiert werden muss
- Ein Alarm der Aufsicht erreicht NIKA einmal, mit allem, was ihr Szenario braucht, und wird nicht zusätzlich als Benachrichtigung gesprochen
- Die Antwort auf eine Anfrage, die ein Elternteil erlaubt hat, bringt mit, was getan wurde

## [0.1.0]

- Erste Version: VION findet NIKA im Heimnetz und verbindet sie mit einem Code, den sie ausspricht; NIKA sagt die Benachrichtigungen von VION; sie fragt VION nach der Bildschirmzeit von VOICE und gibt mehr Zeit (Minuten, ohne Pause, bis zu einer Uhrzeit) mit der Erlaubnis eines Elternteils auf dem Telefon, auf dieser Seite oder im Chat des Assistenten; ein Journal; Werkzeuge des Assistenten für all das
