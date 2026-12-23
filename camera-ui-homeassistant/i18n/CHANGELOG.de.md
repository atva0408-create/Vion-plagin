## [1.2.0]

- Das Plugin heißt VION Home: Es verbindet VION mit VION Home oder jedem Home Assistant. Adresse, Token, Sensoren und Benachrichtigungen bleiben, wie sie eingestellt waren
- Die Seite VION Home in VION (in Versionen mit dieser Seite): Seiten aus Kacheln mit den Räumen, Geräten und Szenen des Hauses neben Kameras, Ereignissen und Tür; der Zustand folgt dem Haus, ein Befehl wird mit dem Zustand danach beantwortet
- Der Reiter Zugriff: Administratoren geben jedem Benutzer das ganze Haus, einzelne Räume oder Geräte frei, zum Ansehen oder zum Schalten; Schlösser, Tore, Sirenen und Alarmanlage werden eigens erlaubt. Ohne Freigabe sieht ein Benutzer kein Gerät
- Ein abgelehntes Zugriffstoken wird im Protokoll und auf der Seite so genannt; zuvor sah es aus wie ein Haus, das nicht antwortet
- VION Home selbst öffnet sich in einem Fenster von VION: für Administratoren und alle, denen sie es auf dem Reiter Zugriff erlauben (in VION-Versionen, die dieses Fenster haben)
- Ein VION Home, das per Code mit VION verbunden ist, meldet sich selbst an: im selben Netz direkt, von einem anderen Ort über VION Cloud. Adresse und Token sind nicht einzugeben; eine in den Einstellungen eingetragene Adresse geht vor

## [1.1.4]

- Ein Schloss, das der VION-Assistent auf «locked» stellen soll, wird verriegelt: jeder Wert außer der Zahl 0 entriegelte es, und der Assistent nennt die Zustände locked und unlocked. Schloss, Garagentor und Alarmanlage nehmen die Nummern ihrer Zustände und die Namen, die VION zeigt (locked, unlocked; open, closed; armed_home, armed_away, armed_night, disarmed); Schalter, Licht und Sirene nehmen on und off, und «off» schaltet sie nicht mehr ein. Jeder andere Wert wird abgelehnt
- Ein Befehl, den das Plugin nicht ausgeführt hat (unbekannter Wert, Home Assistant nicht verbunden oder lehnt ab), wird VION als fehlgeschlagen gemeldet, und das Gerät behält seinen Zustand; zuvor sagten VION und der Assistent, er sei erledigt
- Die Entitäten von Home Assistant (das Werkzeug entities des Assistenten) stehen wie der Dienstaufruf nur den Administratoren von VION zur Verfügung: ein Benutzer, der nur einige Kameras sieht, las über den Assistenten jede Entität des Hauses, auch Schlösser und Alarmanlage

## [1.1.3]

- Der Name wird VION geschrieben

## [1.1.2]

- Eine Benachrichtigung, die Home Assistant nicht zustellen konnte (Dienst verschwunden, Home Assistant nicht erreichbar, Fehler seines notify), wird VION als nicht zugestellt gemeldet, sodass der Ersatzkanal einer Route (Telegram, eine Station) greift; zuvor galt jede Benachrichtigung als zugestellt

## [1.1.1]

- Ein Aufruf über den VION-Assistenten wirkt nur auf die eine Entität, die die Bestätigung nennt: Ein Aufruf, der zusätzlich einen Bereich, ein Gerät, eine Etage oder ein Label nannte (etwa eine Lampe „in der Küche“ ausschalten), hätte auf alle davon gewirkt und wird jetzt abgelehnt

## [1.1.0]

### Hinzugefügt

- **Der VION-Assistent** zeigt die Entitäten von Home Assistant mit Bereich und Zustand und startet eine Szene, ein Skript oder eine Automation, schaltet Licht oder Schalter, bewegt Abdeckungen und stellt das Klima ein („schalte die Abendszene ein“). Jeder Aufruf wird im Chat bestätigt und ist nur Administratoren erlaubt. Andere Domänen (Schlösser, Alarmzentrale, Home Assistant selbst) bleiben gesperrt, bis sie in der neuen Einstellung „Domänen für den Assistenten“ ergänzt werden.

## [1.0.18]

- Beschreibung, Einstellungen und Änderungsliste des Plugins sind jetzt auf Deutsch, Englisch und Russisch verfügbar und folgen der Sprache der Oberfläche

## [1.0.17]

- Kompatibilitätsupdate für die aktuelle VION-Version

## [1.0.16]

- **Home-Assistant-Entitäten werden wieder zur Übernahme angeboten.** Ein einzelnes Gerät mit Zahlen in seinen Kennungen oder eine Entität, deren Name nur aus einer Zahl bestand, ließ die gesamte Suche scheitern.

## [1.0.15]

- Kompatibilitätsupdate für die aktuelle VION-Version

## [1.0.14]

- Kompatibilitätsupdate für die aktuelle VION-Version

## [1.0.13]

- **Ein Tipp auf die Benachrichtigung öffnet das Ereignis.** Die Home-Assistant-App springt in das VION-Panel, direkt zur Zeitleiste der Kamera im Moment der Erkennung. Erfordert die VION-Integration für Home Assistant mit dem Panel in der Seitenleiste; ohne sie öffnet der Tipp weiterhin nur die App.

## [1.0.12]

**Erfordert VION 2.1.13 oder neuer.**

- **Übernommene Entitäten bleiben übernommen, auch nach einem Neustart des Plugins oder von VION.** Die Liste führt jetzt VION, das Plugin kann sie nicht mehr verlieren.
- **Wird eine Entität in Home Assistant umbenannt, bleibt der Sensor erhalten**, samt Kamera-Zuweisungen, Automatisierungen und Verlauf.
- **In Home Assistant gelöschte Entitäten werden in VION als entfernt markiert.** Sie bleiben mit allem, was ihnen zugewiesen ist, bestehen, bis Sie sie auch auf der Seite „Sensoren“ löschen.
- **Bilder in Benachrichtigungen erscheinen auf dem Telefon.** Ohne Fernzugriff ließ sich das Bild nur im Heimnetz laden, Home-Assistant-Benachrichtigungen kamen deshalb meist ohne Bild an. Bilder werden jetzt über Home Assistant selbst geladen. Erfordert die VION-Integration für Home Assistant 0.4.0.
- **Eine Push-Nachricht pro Telefon.** Das Plugin bot den Sammeldienst für Benachrichtigungen von Home Assistant, den eigenen Dienst des Telefons und die Benachrichtigungs-Entität des Telefons als drei getrennte Ziele an, eine Benachrichtigung kam deshalb bis zu dreimal an. Jetzt werden nur noch echte Geräte als Ziele aufgeführt. Folgemeldungen zum selben Ereignis ersetzen die Benachrichtigung, statt sich zu stapeln, und stille Aktualisierungen bleiben still.
- Einmalig nach diesem Update: Mit Version 1.0.11 übernommene Entitäten erscheinen wieder als entdeckt, ihre alten Einträge werden als entfernt markiert. Löschen Sie die alten Einträge und übernehmen Sie die Entitäten erneut.

## [1.0.11]

- Entitäten werden jetzt nach Ihrer Auswahl importiert. Statt jede Entität zu importieren, die es versteht, führt das Plugin sie im Bereich „Entdeckt“ der Seite „Sensoren“ auf, mit Name, Typ und Raum. Sie wählen aus, was übernommen wird; das Löschen eines Sensors dort beendet dessen Import dauerhaft. Das gilt auch für Entitäten, die frühere Versionen importiert haben: Nach dem Update erscheinen sie alle wieder als entdeckt, wählen Sie also die aus, die Sie tatsächlich nutzen. Ihre alten Einträge werden automatisch bereinigt, eine erneut übernommene Entität beginnt daher neu, ohne frühere Kamera-Zuweisungen. Erfordert VION 2.1.11 oder neuer.

## [1.0.10]

- Kompatibilitätsupdate für die aktuelle VION-Version

## [1.0.8]

- Die Protokollmeldung über importierte Entitäten erscheint jetzt nur noch beim Start und wenn tatsächlich Entitäten hinzugekommen oder entfallen sind, statt sich alle paar Minuten zu wiederholen
- Kompatibilitätsupdate für die aktuelle VION-Version

## [1.0.7]

- **Verbindung innerhalb des Home-Assistant-Add-ons behoben.** Dem Add-on fehlte die Berechtigung für den Zugriff auf Home Assistant, die automatische Verbindung wurde deshalb stets mit der Meldung „rejected the access token“ abgelehnt. Aktualisieren Sie das VION-Add-on auf 0.1.7, dann funktioniert die Verbindung wieder ohne jede Konfiguration.
- **Eine manuell eingetragene URL und ein Token haben jetzt Vorrang vor der Add-on-Verbindung.** Zuvor hatte die automatische Verbindung des Add-ons immer Vorrang, eigene Zugangsdaten blieben daher wirkungslos.
- Kompatibilitätsupdate für die aktuelle VION-Version

## [1.0.6]

- **Benachrichtigungs-Entitäten funktionieren als Ziele.** Benachrichtigungs-Entitäten von Home Assistant erscheinen jetzt unter „Einstellungen“ > „Benachrichtigungen“. Ein Ziel, an das der Versand immer mit einem Fehler scheiterte, wird nicht mehr angezeigt. Diese Ziele übertragen nur Titel und Text; ein Bild nimmt Home Assistant dort nicht an.

## [1.0.5]

**Erfordert VION 2.1.3 oder neuer. Wenn Sie die VION-Integration in Home Assistant nutzen, aktualisieren Sie auch diese.**

- **Importierte Sensoren überfluten Home Assistant nicht mehr mit VION-Geräten.** Importierte Sensoren werden standardmäßig nicht mehr an andere Systeme weitergegeben und mit ihrer Herkunft gekennzeichnet. Die VION-Integration und die MQTT-Anbindung senden sie daher nie zurück an Home Assistant, auch wenn Sie sie an andere Systeme wie HomeKit weitergeben. Bestehende Importe werden beim nächsten Start des Plugins gekennzeichnet; laden Sie die VION-Integration in Home Assistant einmal neu, um die überzähligen Geräte zu entfernen.

## [1.0.4]

- **Importschleife mit der MQTT-Anbindung von VION behoben.** Sensoren, die VION an Home Assistant weitergegeben hatte, konnten sofort wieder importiert werden, wodurch endlos Duplikate entstanden. Neue Entitäten werden jetzt nur noch nach einer Prüfung übernommen, die von VION selbst weitergegebene Sensoren erkennt; ist diese Prüfung nicht möglich, pausiert der Import, statt ungeprüft weiterzulaufen.

## [1.0.3]

- Fehlerbehebungen

## [1.0.2]

- **Benachrichtigungsdienste von Home Assistant stellen VION-Benachrichtigungen zu.** Unter „Einstellungen“ > „Benachrichtigungen“ bietet das Plugin jetzt jeden Benachrichtigungsdienst, den Home Assistant kennt (Companion-App, Sprachausgabe, Telegram und weitere), als Ziel an. Wählen Sie einen Dienst, und VION-Meldungen kommen auf diesem Kanal mit Titel, Text und Bild an.

## [1.0.1]

- Kleinere Korrekturen und Verbesserungen

## [1.0.0]

- Erste Veröffentlichung
