package ru.sirius.biotech

internal object LocalEndpoint {
    fun parse(input: String, defaultPort: Int): String {
        val address = input.trim().removePrefix("http://").removeSuffix("/")
        val host = address.substringBefore(':')
        val port = address.substringAfter(':', defaultPort.toString())
        require(host in setOf("10.0.2.2", "127.0.0.1") &&
            port.matches(Regex("[0-9]{1,5}")) && port.toInt() in 1..65535) {
            "Разрешены только 10.0.2.2 для эмулятора и 127.0.0.1 для USB. Для других серверов нужна сборка с HTTPS."
        }
        return "http://$host:${port.toInt()}/"
    }
}
