# Hikvision

„Bei Hik-Connect anmelden“ wählen, das Land des Kontos angeben und anmelden, um die Kanäle zu sehen. Maßgeblich ist das bei der Registrierung gewählte Land: Ein Konto besteht nur auf dem Server seines Landes. Das Video kommt direkt vom Gerät (P2P). Lässt sein Netz das nicht zu, kommt es wie in der App über die Server von Hik-Connect: Der NVR braucht dafür ausgehenden Internetzugang, und der Weg von diesen Servern zum NVR ist nicht verschlüsselt. Wenn Sie das nicht möchten, verbinden Sie das Gerät per IP. Ein Kanal ohne Kamera liefert kein Video. Geräte mit in Hik-Connect eingeschalteter Videoverschlüsselung werden nicht unterstützt: Schalten Sie sie aus oder verbinden Sie das Gerät per IP. Zusätzliche Anmeldeprüfungen (Bildcode, Bestätigung eines neuen Geräts) werden nicht unterstützt. Für eine neue Suche erneut mit demselben Konto anmelden.

Im lokalen Netzwerk „Per IP verbinden“ wählen. Private IPv4-Adresse, Gerätezugangsdaten, Kanal und RTSP-Port eingeben. Einzelkameras verwenden meist Kanal 1 und Port 554. Alle Kanäle des Geräts teilen sich Konto und Port.

Unter Einstellungen → Kameras → Entdeckt einen Kanal wählen und bestätigen. H.264 und H.265 werden unterstützt. Video über das Internet hängt von der Upload-Geschwindigkeit des Geräts ab. Auf demselben Server wie den Videodienst des NVR installieren.

„Video prüfen“ prüft den Paketempfang. Livebild, Aufnahmemodus und einen Archivabschnitt prüfen. Zugangsdaten beim Assistenten nur in der Bestätigungskarte eingeben.

Zugangsdaten bleiben zur Wiederverbindung auf diesem NVR. Nach Serverwechsel erneut eingeben. Trennen beendet Livebild und neue Aufnahmen. Kamera und Archiv bleiben erhalten. Beim letzten Kanal werden die Zugangsdaten des Geräts entfernt.
