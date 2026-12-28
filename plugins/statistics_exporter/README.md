# Clusterio Statistics Exporter Plugin

Plugin exporting item production, fluid production, kill count, entity build and pollution statistics to the Prometheus integration to Clusterio.


## Installation

Run the following commands in the folder Clusterio is installed to:

    npm install @clusterio/plugin-statistics_exporter
    npx clusteriocontroller plugin add @clusterio/plugin-statistics_exporter

Substitute clusteriocontroller with clusteriohost or clusterioctl if this a dedicate host or ctl installation respectively.


## Instance Configuration

### statistics_exporter.command_timeout

Timeout in seconds to wait for the statistics gathering command to the Factorio server to return the result.
If the timeout is exceeded the previous collected results are returned instead.
Normally the command returns immediately with the data, but if the RCON interface is overloaded then the command may take too long to timely answer the metrics collection request.

Defaults to `1`.
