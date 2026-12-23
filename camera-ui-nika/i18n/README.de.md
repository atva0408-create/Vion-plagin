# NIKA

Verbindet VION mit NIKA, der Sprachassistentin des Hauses. NIKA sagt, was VION mitzuteilen hat, zum Beispiel dass ein Kind den Computer zur Pause nicht verlassen hat, und ein Elternteil kann ihr sagen «gib ihm noch eine Stunde».

## Was es tut

- Findet jede NIKA im Heimnetz von selbst. Zum Verbinden sagt NIKA einen Code aus 6 Ziffern, und Sie geben ihn in VION ein. Danach finden sie einander wieder, wenn sich eine Adresse ändert oder ein Gerät neu startet.
- NIKA sagt die Benachrichtigungen von VION, wie ein Lautsprecher: die Hinweise der Bildschirmzeit von VOICE, Zonenregeln, Ereignisse. Welche Benachrichtigungen zu ihr gehen, wird unter Einstellungen → Benachrichtigungen eingestellt, wie für jedes Gerät.
- NIKA kann VION nach der Bildschirmzeit fragen («wie lange hat er heute gespielt», «wann ist Pause») und mehr Zeit geben, wenn ein Erwachsener es ihr sagt: noch N Minuten, ohne die nächste Pause oder «bis 23:00».
- Zeit wird nur mit der Erlaubnis eines Elternteils gegeben. Eine Stimme beweist nicht, wer spricht. NIKA fragt, die Eltern erhalten eine Benachrichtigung und antworten auf dieser Seite oder im Chat des Assistenten, und NIKA sagt im Raum, was daraus wurde. Eine Anfrage ohne Antwort nach 10 Minuten wird abgelehnt. Wenn Sie wollen, wird die Zeit sofort gegeben, und die Eltern erfahren, was gegeben wurde.
- Aufsicht: NIKA kann VION bitten, mit einer Kamera auf ein Kind zu achten. VION zeigt einem Bildmodell nach Zeitplan oder auf Anfrage ein Bild des Zimmers und beantwortet ihre Fragen — was das Kind macht, ob es im Bett ist, ob Spielzeug auf dem Boden liegt — und sagt ihr, wenn sich eine Antwort ändert oder ein Alarm ausgelöst wird («mehr als eine Stunde am Computer»). NIKA bekommt Antworten und einen Satz, nie die Bilder; standardmäßig sieht sie nur ein Modell im Haus. Nachsehen und Lesen gehen sofort; Anlegen, Ändern und Löschen einer Aufgabe warten auf ein Elternteil. Die Aufgaben stehen auch in den Kameraeinstellungen → «Aufsicht».
- An der Tür (DOOR.md): Eine NIKA, die es anbietet, gibt dem Türagenten der Gegensprechanlage ihr Modell und ihre Stimme — das Modell wird der Gegensprechanlage unter Einstellungen → Assistent zugewiesen, die Stimme in den Einstellungen der Gegensprechanlage. Ihr Modell bekommt jede Anfrage, wie sie ist, ohne ihr Gedächtnis und ohne Angaben über das Haus, und speichert nichts. Jedes Klingeln an einer Sprechstelle erreicht sie mit Schnappschuss, wer erkannt wurde, und den Streams der Kamera der Sprechstelle — damit sie auf einem eingeschalteten Fernseher zeigt, wer gekommen ist.
- Der Rekorder: NIKA lässt sich fragen, was die Kameras gesehen haben, wer wann kam und ob alles aufgenommen wird. VION sieht selbst in Kameras und Archiv nach und antwortet in ein bis drei Sätzen. Wenn der Administrator es ankreuzt, kann sie auch die Überwachung einschalten, eine Kamera einige Minuten aufnehmen, Benachrichtigungen zeitweise ausschalten und eine Automatisierung starten. Die Überwachung geht nur nach einer Antwort in VION aus: Eine Stimme beweist nicht, wer spricht.
- Das Journal auf dieser Seite hält fest, worum NIKA gebeten wurde und was daraus wurde.
- Der Assistent von VION kann dasselbe in Worten: NIKA verbinden oder trennen, die Einstellungen ändern, eine Anfrage beantworten, NIKA einen Satz sagen lassen.

## Einrichten

1. NIKA und VION müssen im selben Heimnetz sein. Läuft VION in einem Container, braucht es das Netz seines Hosts.
2. Plugins → NIKA → «NIKA verbinden». Wählen Sie sie in der Liste oder geben Sie ihre Adresse an, wenn sie nicht gefunden wird. Ist VION Home per Code mit VION verbunden, erreicht „Über VION Home“ sie, wo immer dieses Haus ist.
3. NIKA sagt einen Code. Geben Sie ihn innerhalb von 5 Minuten ein.
4. Zum Prüfen «Satz über NIKA sagen» verwenden.

Für die Bildschirmzeit braucht es die Erweiterung VOICE mit einem Bildschirmzeit-Szenario des Kindes. Für Fragen zu den Kameras braucht es ein Modell des Assistenten von VION: Einstellungen → Assistent.

## Einstellungen

- **Erlaubnisse per Stimme**: ein Elternteil bestätigt (Standard), oder es geschieht sofort und die Eltern werden informiert. Das Ausschalten der Überwachung wird immer bestätigt.
- **Was NIKA von VION erbitten darf**: die Befehle, die NIKA beim Verbinden erfährt. Einen nicht angehakten kann sie nicht erbitten. Was am Rekorder etwas ändert, ist aus, bis Sie es ankreuzen.
- **Anfragen, die auf ein Elternteil warten**, **Anfrage beantworten**: worum NIKA gebeten wurde und die Antwort darauf.
- **Journal**: die letzten Anfragen und was daraus wurde.
- **NIKAs Modell fragen**, **NIKAs Stimme testen**: prüfen ihr Modell und ihre Stimme für die Tür; gezeigt werden die Antwort, die Länge des Tons und die Dauer, nichts wird abgespielt.
- **NIKA trennen**: VION und NIKA vergessen einander.

## Wie die Verbindung geschützt ist

Der Code, den NIKA ausspricht, zeigt, dass das zu verbindende VION der Person neben ihr gehört. Danach beweist bei jeder Verbindung jede Seite, dass sie den Schlüssel hat, ohne den Schlüssel selbst zu senden. Ein Gerät, das sich nur als NIKA ausgibt, wird abgelehnt. Jede Nachricht ist signiert, sodass unterwegs keine geändert, wiederholt oder hinzugefügt werden kann. Die Nachrichten sind nicht verschlüsselt: im Heimnetz können sie gelesen, aber nicht geändert werden.
