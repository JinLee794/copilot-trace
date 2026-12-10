// Known technologies: which package, container image or host name stands for which database, queue, API...
// One table feeds three Maps that are built once. A package name matches its entry exactly or by the longest prefix that
// ends at a `/`, `.`, `-` or `:` boundary, so `@aws-sdk/client-s3/commands`, `Azure.AI.OpenAI.Assistants` and
// `github.com/jackc/pgx/v5` all land on the right technology. Keys are shared across lookups so the same technology
// merges into one node whether it was found as a dependency, a compose service or a URL.
import type { ExternalCategory } from './types'

export interface Tech {
  key: string
  label: string
  category: ExternalCategory
}

interface Row {
  key: string
  label: string
  category: ExternalCategory
  /** Space separated package names, namespaces and module paths. */
  pkgs?: string
  /** Space separated image repositories without registry and tag. */
  images?: string
  /** Space separated host names; each also matches its subdomains. */
  hosts?: string
}

const orm = (name: string, pkgs: string): Row => ({ key: 'sql', label: `SQL database (via ${name})`, category: 'database', pkgs })

const ROWS: Row[] = [
  // databases
  {
    key: 'postgres', label: 'PostgreSQL', category: 'database',
    pkgs: 'pg pg-promise pg-pool pg-native postgres postgres-js slonik @vercel/postgres @neondatabase/serverless @supabase/postgres-js psycopg psycopg2 psycopg2-binary asyncpg pg8000 '
      + 'npgsql npgsql.entityframeworkcore.postgresql github.com/jackc/pgx github.com/lib/pq tokio-postgres org.postgresql org.postgresql:postgresql '
      + '@mikro-orm/postgresql postgresql',
    images: 'postgres postgresql postgis/postgis timescale/timescaledb timescale/timescaledb-ha bitnami/postgresql bitnami/postgresql-repmgr pgvector/pgvector ankane/pgvector supabase/postgres citusdata/citus',
    hosts: 'postgres.database.azure.com neon.tech'
  },
  {
    key: 'mysql', label: 'MySQL', category: 'database',
    pkgs: 'mysql mysql2 @planetscale/database mysqlclient pymysql aiomysql mysql-connector-python mysql.data mysqlconnector pomelo.entityframeworkcore.mysql '
      + 'github.com/go-sql-driver/mysql com.mysql mysql:mysql-connector-java @mikro-orm/mysql',
    images: 'mysql mysql/mysql-server bitnami/mysql percona percona/percona-server',
    hosts: 'mysql.database.azure.com psdb.cloud'
  },
  { key: 'mariadb', label: 'MariaDB', category: 'database', pkgs: 'mariadb org.mariadb.jdbc', images: 'mariadb bitnami/mariadb' },
  {
    key: 'mongodb', label: 'MongoDB', category: 'database',
    pkgs: 'mongodb mongoose mongoose-paginate mongodb-memory-server pymongo motor mongoengine beanie mongodb.driver go.mongodb.org/mongo-driver org.mongodb '
      + 'spring-boot-starter-data-mongodb mongoid mongodb/mongodb @mikro-orm/mongodb',
    images: 'mongo mongodb/mongodb-community-server mongodb/mongodb-enterprise-server bitnami/mongodb percona/percona-server-mongodb',
    hosts: 'mongodb.net mongodb.com'
  },
  {
    key: 'sqlserver', label: 'SQL Server', category: 'database',
    pkgs: 'mssql tedious pyodbc pymssql microsoft.data.sqlclient system.data.sqlclient microsoft.entityframeworkcore.sqlserver github.com/denisenkom/go-mssqldb '
      + 'github.com/microsoft/go-mssqldb com.microsoft.sqlserver tiny-tds @mikro-orm/mssql',
    images: 'mssql/server microsoft/mssql-server microsoft/mssql-server-linux azure-sql-edge',
    hosts: 'database.windows.net'
  },
  {
    key: 'sqlite', label: 'SQLite', category: 'database',
    pkgs: 'sqlite sqlite3 better-sqlite3 aiosqlite sqlite-utils rusqlite microsoft.data.sqlite system.data.sqlite microsoft.entityframeworkcore.sqlite '
      + 'github.com/mattn/go-sqlite3 modernc.org/sqlite org.xerial:sqlite-jdbc @libsql/client libsql @mikro-orm/sqlite'
  },
  {
    key: 'cosmosdb', label: 'Azure Cosmos DB', category: 'database',
    pkgs: '@azure/cosmos microsoft.azure.cosmos microsoft.azure.documentdb azure-cosmos azure.cosmos com.azure.cosmos microsoft.entityframeworkcore.cosmos '
      + 'github.com/azure/azure-sdk-for-go/sdk/data/azcosmos',
    images: 'cosmosdb/linux/azure-cosmos-emulator',
    hosts: 'documents.azure.com cosmos.azure.com'
  },
  {
    key: 'dynamodb', label: 'DynamoDB', category: 'database',
    pkgs: '@aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb @aws-sdk/util-dynamodb dynamoose dynamodb-toolbox aws-sdk-dynamodb aws-sdk-go-v2/service/dynamodb '
      + 'github.com/aws/aws-sdk-go-v2/service/dynamodb software.amazon.awssdk.services.dynamodb com.amazonaws.services.dynamodbv2 amazon.dynamodbv2 awssdk.dynamodbv2 awssdk.dynamodb',
    images: 'amazon/dynamodb-local',
    hosts: 'dynamodb.amazonaws.com'
  },
  { key: 'firestore', label: 'Cloud Firestore', category: 'database', pkgs: '@google-cloud/firestore google-cloud-firestore google.cloud.firestore cloud.google.com/go/firestore', hosts: 'firestore.googleapis.com' },
  { key: 'firebase', label: 'Firebase', category: 'database', pkgs: 'firebase firebase-admin @firebase firebase_admin pyrebase4 pyrebase', hosts: 'firebaseio.com firebaseapp.com firebasestorage.googleapis.com' },
  { key: 'supabase', label: 'Supabase', category: 'database', pkgs: '@supabase supabase supabase-js supabase-py', hosts: 'supabase.co supabase.in' },
  { key: 'clickhouse', label: 'ClickHouse', category: 'database', pkgs: '@clickhouse/client clickhouse-driver clickhouse-connect clickhouse.client', images: 'clickhouse/clickhouse-server' },
  { key: 'neo4j', label: 'Neo4j', category: 'database', pkgs: 'neo4j neo4j-driver neo4j.driver org.neo4j', images: 'neo4j' },
  { key: 'cassandra', label: 'Cassandra', category: 'database', pkgs: 'cassandra-driver cassandra datastax cassandracsharpdriver com.datastax.oss gocql github.com/gocql/gocql', images: 'cassandra bitnami/cassandra' },
  { key: 'couchdb', label: 'CouchDB', category: 'database', pkgs: 'pouchdb couchdb', images: 'couchdb' },
  { key: 'influxdb', label: 'InfluxDB', category: 'database', pkgs: '@influxdata/influxdb-client influxdb influxdb-client influxdb.client', images: 'influxdb bitnami/influxdb' },
  { key: 'cockroachdb', label: 'CockroachDB', category: 'database', pkgs: 'cockroachdb', images: 'cockroachdb/cockroach' },
  { key: 'pinecone', label: 'Pinecone', category: 'database', pkgs: '@pinecone-database/pinecone pinecone pinecone-client', hosts: 'pinecone.io' },
  { key: 'qdrant', label: 'Qdrant', category: 'database', pkgs: '@qdrant/js-client-rest qdrant-client qdrant.client', images: 'qdrant/qdrant' },
  { key: 'chroma', label: 'Chroma', category: 'database', pkgs: 'chromadb', images: 'chromadb/chroma' },

  // ORMs and query builders: they prove a database is used, not which one
  orm('Prisma', '@prisma prisma'),
  orm('TypeORM', 'typeorm'),
  orm('Sequelize', 'sequelize sequelize-typescript'),
  orm('Knex', 'knex'),
  orm('Drizzle', 'drizzle-orm'),
  orm('Kysely', 'kysely'),
  orm('MikroORM', '@mikro-orm/core'),
  orm('SQLAlchemy', 'sqlalchemy sqlmodel alembic flask-sqlalchemy'),
  orm('Peewee', 'peewee'),
  orm('GORM', 'gorm.io github.com/jinzhu/gorm gorm'),
  orm('sqlx', 'sqlx github.com/jmoiron/sqlx'),
  orm('Entity Framework Core', 'microsoft.entityframeworkcore'),
  orm('Dapper', 'dapper'),
  orm('Hibernate', 'org.hibernate hibernate-core org.springframework.data.jpa spring-boot-starter-data-jpa javax.persistence jakarta.persistence'),
  orm('Diesel', 'diesel sea-orm'),
  orm('ActiveRecord', 'activerecord'),
  orm('Doctrine', 'doctrine/dbal doctrine/orm'),
  orm('Eloquent', 'illuminate/database'),

  // caches
  {
    key: 'redis', label: 'Redis', category: 'cache',
    pkgs: 'redis ioredis @redis/client @upstash/redis redis-py aioredis fakeredis stackexchange.redis github.com/go-redis/redis github.com/redis/go-redis github.com/redis/rueidis '
      + 'redis.clients.jedis io.lettuce org.springframework.data.redis spring-boot-starter-data-redis predis/predis phpredis',
    images: 'redis redis/redis-stack redis/redis-stack-server redislabs/redismod bitnami/redis valkey/valkey eqalpha/keydb',
    hosts: 'redis.cache.windows.net upstash.io redislabs.com'
  },
  { key: 'memcached', label: 'Memcached', category: 'cache', pkgs: 'memcached memcached-plus pymemcache pylibmc enyim.caching dalli', images: 'memcached bitnami/memcached' },

  // queues and messaging
  {
    key: 'kafka', label: 'Kafka', category: 'queue',
    pkgs: 'kafkajs node-rdkafka @confluentinc/kafka-javascript kafka-python confluent-kafka aiokafka confluent.kafka github.com/segmentio/kafka-go github.com/shopify/sarama github.com/ibm/sarama '
      + 'rdkafka org.apache.kafka org.springframework.kafka spring-kafka ruby-kafka',
    images: 'apache/kafka bitnami/kafka confluentinc/cp-kafka wurstmeister/kafka'
  },
  { key: 'redpanda', label: 'Redpanda', category: 'queue', images: 'redpandadata/redpanda vectorized/redpanda' },
  {
    key: 'rabbitmq', label: 'RabbitMQ', category: 'queue',
    pkgs: 'amqplib amqp-connection-manager pika aio-pika rabbitmq.client masstransit.rabbitmq github.com/streadway/amqp github.com/rabbitmq/amqp091-go lapin bunny '
      + 'com.rabbitmq org.springframework.amqp spring-boot-starter-amqp php-amqplib/php-amqplib',
    images: 'rabbitmq bitnami/rabbitmq'
  },
  {
    key: 'azure-service-bus', label: 'Azure Service Bus', category: 'queue',
    pkgs: '@azure/service-bus azure-servicebus azure.servicebus azure.messaging.servicebus microsoft.azure.servicebus microsoft.azure.webjobs.extensions.servicebus com.azure.messaging.servicebus '
      + 'github.com/azure/azure-sdk-for-go/sdk/messaging/azservicebus masstransit.azureservicebus',
    images: 'azure-messaging/servicebus-emulator',
    hosts: 'servicebus.windows.net'
  },
  {
    key: 'azure-event-hubs', label: 'Azure Event Hubs', category: 'queue',
    pkgs: '@azure/event-hubs @azure/eventhubs-checkpointstore-blob azure-eventhub azure.eventhub azure.messaging.eventhubs microsoft.azure.eventhubs com.azure.messaging.eventhubs '
      + 'github.com/azure/azure-sdk-for-go/sdk/messaging/azeventhubs'
  },
  { key: 'sqs', label: 'Amazon SQS', category: 'queue', pkgs: '@aws-sdk/client-sqs sqs-consumer aws-sdk-sqs amazon.sqs awssdk.sqs github.com/aws/aws-sdk-go-v2/service/sqs software.amazon.awssdk.services.sqs', hosts: 'sqs.amazonaws.com' },
  { key: 'sns', label: 'Amazon SNS', category: 'queue', pkgs: '@aws-sdk/client-sns aws-sdk-sns amazon.simplenotificationservice awssdk.sns github.com/aws/aws-sdk-go-v2/service/sns software.amazon.awssdk.services.sns', hosts: 'sns.amazonaws.com' },
  {
    key: 'nats', label: 'NATS', category: 'queue',
    pkgs: 'nats nats.ws nats-py nats.net nats.client github.com/nats-io/nats.go async-nats',
    images: 'nats bitnami/nats'
  },
  { key: 'bullmq', label: 'BullMQ', category: 'queue', pkgs: 'bullmq bull bull-board @bull-board' },
  { key: 'celery', label: 'Celery', category: 'queue', pkgs: 'celery django-celery-beat' },
  { key: 'sidekiq', label: 'Sidekiq', category: 'queue', pkgs: 'sidekiq resque' },
  { key: 'google-pubsub', label: 'Google Pub/Sub', category: 'queue', pkgs: '@google-cloud/pubsub google-cloud-pubsub google.cloud.pubsub.v1 cloud.google.com/go/pubsub' },
  { key: 'activemq', label: 'ActiveMQ', category: 'queue', pkgs: 'org.apache.activemq stompit stomp.py', images: 'apache/activemq-classic rmohr/activemq' },
  { key: 'pulsar', label: 'Apache Pulsar', category: 'queue', pkgs: 'pulsar-client pulsar org.apache.pulsar github.com/apache/pulsar-client-go', images: 'apachepulsar/pulsar' },

  // storage
  {
    key: 's3', label: 'Amazon S3', category: 'storage',
    pkgs: '@aws-sdk/client-s3 @aws-sdk/lib-storage @aws-sdk/s3-request-presigner aws-sdk-s3 minio s3fs amazon.s3 awssdk.s3 github.com/aws/aws-sdk-go-v2/service/s3 '
      + 'github.com/minio/minio-go software.amazon.awssdk.services.s3 com.amazonaws.services.s3 multer-s3',
    images: 'minio/minio bitnami/minio',
    hosts: 's3.amazonaws.com'
  },
  {
    key: 'azure-blob', label: 'Azure Blob Storage', category: 'storage',
    pkgs: '@azure/storage-blob @azure/storage-queue azure-storage-blob azure.storage.blob azure.storage.blobs azure.storage.queue azure.storage.queues microsoft.azure.storage.blob microsoft.windowsazure.storage com.azure.storage.blob '
      + 'github.com/azure/azure-sdk-for-go/sdk/storage/azblob',
    images: 'azure-storage/azurite',
    hosts: 'blob.core.windows.net queue.core.windows.net table.core.windows.net file.core.windows.net dfs.core.windows.net'
  },
  { key: 'gcs', label: 'Google Cloud Storage', category: 'storage', pkgs: '@google-cloud/storage google-cloud-storage google.cloud.storage.v1 cloud.google.com/go/storage', hosts: 'storage.googleapis.com' },
  { key: 'cloudinary', label: 'Cloudinary', category: 'storage', pkgs: 'cloudinary cloudinary-core cloudinarydotnet', hosts: 'cloudinary.com' },
  { key: 'uploadthing', label: 'UploadThing', category: 'storage', pkgs: 'uploadthing @uploadthing' },

  // search
  {
    key: 'elasticsearch', label: 'Elasticsearch', category: 'search',
    pkgs: '@elastic/elasticsearch elasticsearch elasticsearch-dsl elastic.clients.elasticsearch github.com/elastic/go-elasticsearch org.elasticsearch spring-data-elasticsearch',
    images: 'elasticsearch elasticsearch/elasticsearch bitnami/elasticsearch',
    hosts: 'elastic-cloud.com'
  },
  { key: 'opensearch', label: 'OpenSearch', category: 'search', pkgs: '@opensearch-project/opensearch opensearch-py opensearch.client org.opensearch.client', images: 'opensearchproject/opensearch' },
  { key: 'algolia', label: 'Algolia', category: 'search', pkgs: 'algoliasearch algolia react-instantsearch instantsearch.js', hosts: 'algolia.net algolianet.com' },
  { key: 'meilisearch', label: 'Meilisearch', category: 'search', pkgs: 'meilisearch meilisearch-js', images: 'getmeili/meilisearch' },
  { key: 'typesense', label: 'Typesense', category: 'search', pkgs: 'typesense', images: 'typesense/typesense' },
  { key: 'solr', label: 'Apache Solr', category: 'search', pkgs: 'solr pysolr org.apache.solr', images: 'solr apache/solr' },
  { key: 'azure-search', label: 'Azure AI Search', category: 'search', pkgs: '@azure/search-documents azure-search-documents azure.search.documents com.azure.search', hosts: 'search.windows.net' },

  // AI
  {
    key: 'openai', label: 'OpenAI', category: 'ai',
    pkgs: 'openai @azure/openai azure.ai.openai azure-ai-openai @ai-sdk/openai @langchain/openai langchain-openai github.com/sashabaranov/go-openai github.com/openai/openai-go com.openai betalgo.openai',
    hosts: 'api.openai.com openai.azure.com'
  },
  { key: 'anthropic', label: 'Anthropic', category: 'ai', pkgs: '@anthropic-ai anthropic @ai-sdk/anthropic @langchain/anthropic github.com/anthropics/anthropic-sdk-go', hosts: 'api.anthropic.com' },
  { key: 'google-ai', label: 'Google Gemini', category: 'ai', pkgs: '@google/generative-ai @google/genai google-generativeai google-genai @ai-sdk/google', hosts: 'generativelanguage.googleapis.com' },
  { key: 'azure-ai', label: 'Azure AI', category: 'ai', pkgs: '@azure/ai azure-ai azure.ai @azure-rest/ai azure-cognitiveservices azure.cognitiveservices com.azure.ai', hosts: 'cognitiveservices.azure.com' },
  { key: 'huggingface', label: 'Hugging Face', category: 'ai', pkgs: '@huggingface transformers huggingface-hub huggingface_hub', hosts: 'huggingface.co' },
  { key: 'langchain', label: 'LangChain', category: 'ai', pkgs: 'langchain @langchain langchain-core langchain-community langgraph llamaindex llama-index' },
  { key: 'mistral', label: 'Mistral AI', category: 'ai', pkgs: '@mistralai mistralai', hosts: 'api.mistral.ai' },
  { key: 'cohere', label: 'Cohere', category: 'ai', pkgs: 'cohere-ai cohere', hosts: 'api.cohere.ai api.cohere.com' },
  { key: 'groq', label: 'Groq', category: 'ai', pkgs: 'groq-sdk groq', hosts: 'api.groq.com' },
  { key: 'ollama', label: 'Ollama', category: 'ai', pkgs: 'ollama', images: 'ollama/ollama' },
  { key: 'vercel-ai', label: 'Vercel AI SDK', category: 'ai', pkgs: '@ai-sdk' },

  // auth
  { key: 'azure-ad', label: 'Microsoft Entra ID', category: 'auth', pkgs: 'msal @azure/msal-node @azure/msal-browser @azure/msal-react @azure/identity azure-identity azure.identity microsoft.identity.client microsoft.identity.web microsoft.aspnetcore.authentication.openidconnect', hosts: 'login.microsoftonline.com' },
  { key: 'auth0', label: 'Auth0', category: 'auth', pkgs: 'auth0 @auth0 express-openid-connect auth0-python', hosts: 'auth0.com' },
  { key: 'okta', label: 'Okta', category: 'auth', pkgs: '@okta okta okta-sdk-python', hosts: 'okta.com oktapreview.com' },
  { key: 'passport', label: 'Passport', category: 'auth', pkgs: 'passport @nestjs/passport' },
  { key: 'clerk', label: 'Clerk', category: 'auth', pkgs: '@clerk', hosts: 'clerk.com clerk.dev' },
  { key: 'keycloak', label: 'Keycloak', category: 'auth', pkgs: 'keycloak-js keycloak-connect python-keycloak org.keycloak', images: 'keycloak/keycloak jboss/keycloak' },
  { key: 'cognito', label: 'Amazon Cognito', category: 'auth', pkgs: '@aws-sdk/client-cognito-identity-provider @aws-sdk/client-cognito-identity amazon-cognito-identity-js aws-amplify', hosts: 'amazoncognito.com' },
  { key: 'azure-keyvault', label: 'Azure Key Vault', category: 'auth', pkgs: '@azure/keyvault azure-keyvault azure.keyvault azure.security.keyvault com.azure.security.keyvault', hosts: 'vault.azure.net' },
  { key: 'firebase-auth', label: 'Firebase Auth', category: 'auth', hosts: 'identitytoolkit.googleapis.com securetoken.googleapis.com' },

  // observability
  { key: 'sentry', label: 'Sentry', category: 'observability', pkgs: '@sentry sentry-sdk sentry sentry.aspnetcore sentry-ruby sentry-go github.com/getsentry/sentry-go sentry/sentry', images: 'getsentry/sentry', hosts: 'sentry.io' },
  { key: 'datadog', label: 'Datadog', category: 'observability', pkgs: 'dd-trace datadog ddtrace datadog-api-client datadog.trace github.com/datadog', images: 'datadog/agent datadoghq/agent', hosts: 'datadoghq.com datadoghq.eu' },
  {
    key: 'application-insights', label: 'Application Insights', category: 'observability',
    pkgs: 'applicationinsights @azure/monitor-opentelemetry @azure/monitor-query microsoft.applicationinsights opencensus-ext-azure azure-monitor-opentelemetry com.microsoft.applicationinsights',
    hosts: 'applicationinsights.azure.com dc.services.visualstudio.com'
  },
  {
    key: 'opentelemetry', label: 'OpenTelemetry', category: 'observability',
    pkgs: '@opentelemetry opentelemetry opentelemetry-api opentelemetry-sdk opentelemetry.api opentelemetry.sdk opentelemetry.exporter go.opentelemetry.io io.opentelemetry opentelemetry-instrumentation',
    images: 'otel/opentelemetry-collector otel/opentelemetry-collector-contrib'
  },
  { key: 'prometheus', label: 'Prometheus', category: 'observability', pkgs: 'prom-client prometheus-client prometheus-net github.com/prometheus io.micrometer micrometer', images: 'prom/prometheus bitnami/prometheus' },
  { key: 'grafana', label: 'Grafana', category: 'observability', images: 'grafana/grafana grafana/loki grafana/tempo grafana/otel-lgtm' },
  { key: 'jaeger', label: 'Jaeger', category: 'observability', pkgs: 'jaeger-client', images: 'jaegertracing/all-in-one jaegertracing/jaeger' },
  { key: 'zipkin', label: 'Zipkin', category: 'observability', images: 'openzipkin/zipkin' },
  { key: 'seq', label: 'Seq', category: 'observability', pkgs: 'seq-logging serilog.sinks.seq', images: 'datalust/seq' },
  { key: 'newrelic', label: 'New Relic', category: 'observability', pkgs: 'newrelic', hosts: 'newrelic.com' },
  { key: 'logrocket', label: 'LogRocket', category: 'observability', pkgs: 'logrocket' },

  // APIs
  { key: 'github-api', label: 'GitHub API', category: 'api', pkgs: '@octokit octokit pygithub github3.py go-github github.com/google/go-github github.com/cli/go-gh', hosts: 'api.github.com' },
  { key: 'stripe', label: 'Stripe', category: 'api', pkgs: 'stripe @stripe stripe-go github.com/stripe/stripe-go stripe.net stripe/stripe-php', hosts: 'stripe.com' },
  { key: 'twilio', label: 'Twilio', category: 'api', pkgs: 'twilio twilio/sdk', hosts: 'twilio.com' },
  { key: 'sendgrid', label: 'SendGrid', category: 'api', pkgs: '@sendgrid sendgrid sendgrid-ruby sendgrid/sendgrid github.com/sendgrid', hosts: 'sendgrid.com sendgrid.net' },
  { key: 'mailgun', label: 'Mailgun', category: 'api', pkgs: 'mailgun.js mailgun-js mailgun', hosts: 'mailgun.net mailgun.com' },
  { key: 'postmark', label: 'Postmark', category: 'api', pkgs: 'postmark postmarker', hosts: 'postmarkapp.com' },
  { key: 'resend', label: 'Resend', category: 'api', pkgs: 'resend', hosts: 'resend.com' },
  { key: 'slack', label: 'Slack', category: 'api', pkgs: '@slack slack-sdk slack-bolt slackclient slack-ruby-client slack.net', hosts: 'slack.com' },
  { key: 'discord', label: 'Discord', category: 'api', pkgs: 'discord.js discord.py discord.net discord', hosts: 'discord.com discordapp.com' },
  { key: 'microsoft-graph', label: 'Microsoft Graph', category: 'api', pkgs: '@microsoft/microsoft-graph-client @microsoft/microsoft-graph-types msgraph msgraph-core msgraph-sdk microsoft.graph microsoft.kiota', hosts: 'graph.microsoft.com' },
  { key: 'azure', label: 'Azure', category: 'api', pkgs: '@azure azure azure.resourcemanager azure.core azure.storage azure.messaging com.azure github.com/azure/azure-sdk-for-go', hosts: 'management.azure.com' },
  {
    key: 'aws', label: 'AWS', category: 'api',
    pkgs: 'aws-sdk @aws-sdk boto3 botocore aioboto3 awssdk amazon aws-sdk-go github.com/aws/aws-sdk-go github.com/aws/aws-sdk-go-v2 software.amazon.awssdk com.amazonaws aws-sdk-ruby aws/aws-sdk-php',
    images: 'localstack/localstack',
    hosts: 'amazonaws.com'
  },
  { key: 'gcp', label: 'Google Cloud', category: 'api', pkgs: '@google-cloud google-cloud google.cloud cloud.google.com/go com.google.cloud google-api-python-client googleapis', hosts: 'googleapis.com' },
  { key: 'google-maps', label: 'Google Maps', category: 'api', pkgs: '@googlemaps @react-google-maps googlemaps google-maps-services-js', hosts: 'maps.googleapis.com' },
  { key: 'mapbox', label: 'Mapbox', category: 'api', pkgs: 'mapbox-gl @mapbox mapbox', hosts: 'mapbox.com' },
  { key: 'shopify', label: 'Shopify', category: 'api', pkgs: '@shopify shopify-api shopifyapi shopify', hosts: 'myshopify.com shopify.com' },
  { key: 'paypal', label: 'PayPal', category: 'api', pkgs: '@paypal paypal paypalrestsdk braintree', hosts: 'paypal.com braintreegateway.com' },
  { key: 'jira', label: 'Jira', category: 'api', pkgs: 'jira jira-client jira.net', hosts: 'atlassian.net atlassian.com' },
  { key: 'openweather', label: 'OpenWeather', category: 'api', hosts: 'openweathermap.org' }
]

type Entry = Tech

function build(): { pkgs: Map<string, Entry>; images: Map<string, Entry>; hosts: Map<string, Entry> } {
  const pkgs = new Map<string, Entry>()
  const images = new Map<string, Entry>()
  const hosts = new Map<string, Entry>()
  for (const row of ROWS) {
    const tech: Tech = { key: row.key, label: row.label, category: row.category }
    for (const name of (row.pkgs ?? '').split(' ')) if (name) pkgs.set(name, tech)
    for (const name of (row.images ?? '').split(' ')) if (name) images.set(name, tech)
    for (const name of (row.hosts ?? '').split(' ')) if (name) hosts.set(name, tech)
  }
  return { pkgs, images, hosts }
}

let tables: ReturnType<typeof build> | null = null
const get = (): ReturnType<typeof build> => (tables ??= build())

const BOUNDARY = /[/.\-:]/

/** Longest entry equal to `name` or to a prefix of it that ends right before a boundary character. */
function longestPrefix(map: ReadonlyMap<string, Entry>, name: string): Entry | null {
  const exact = map.get(name)
  if (exact) return exact
  for (let i = name.length - 1; i > 0; i--) {
    if (!BOUNDARY.test(name[i])) continue
    const hit = map.get(name.slice(0, i))
    if (hit) return hit
  }
  return null
}

/** Strips version specifiers, extras and Go major-version suffixes so `psycopg2[binary]>=2.9` and `x/pgx/v5` look up cleanly. */
function cleanPackage(raw: string): string {
  let s = raw.trim().toLowerCase()
  if (s.length === 0 || s.length > 200) return ''
  if (s.startsWith('npm:')) s = s.slice(4)
  else if (s.startsWith('.') || s.startsWith('/') || s.startsWith('~') || s.startsWith('node:')) return ''
  const cut = s.search(/[\s=<>~!;[(,]|@(?=[\d^~])|@[a-z]*$/)
  if (cut > 0) s = s.slice(0, cut)
  s = s.replace(/\/v\d+(?=\/|$)/g, '').replace(/_/g, '-')
  return s
}

/** npm / PyPI / Go / NuGet / Maven / Cargo / gem / Composer package names and C# / Java namespace prefixes. */
export function techForPackage(name: string): Tech | null {
  const s = cleanPackage(name)
  if (!s) return null
  // Python imports use dots for what PyPI writes with dashes (`azure.cosmos`), so try both spellings.
  return longestPrefix(get().pkgs, s) ?? (s.includes('.') && !s.includes('/') ? longestPrefix(get().pkgs, s.replace(/\./g, '-')) : null)
}

/** Docker image reference: registry, tag and digest are ignored (`mcr.microsoft.com/mssql/server:2022`). */
export function techForImage(image: string): Tech | null {
  let s = image.trim().toLowerCase()
  if (!s || s.length > 300) return null
  s = s.replace(/\$\{[^}]*\}/g, '').replace(/@sha256:[a-f0-9]*$/, '')
  const parts = s.split('/').filter((p) => p.length > 0)
  if (parts.length === 0) return null
  const last = parts.length - 1
  const colon = parts[last].indexOf(':')
  if (colon >= 0) parts[last] = parts[last].slice(0, colon)
  if (parts.length > 1 && (parts[0].includes('.') || parts[0].includes(':') || parts[0] === 'localhost')) parts.shift()
  const map = get().images
  for (let i = 0; i < parts.length; i++) {
    const hit = map.get(parts.slice(i).join('/'))
    if (hit) return hit
  }
  return null
}

const PRIVATE_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|\[?::1?\]?)$/

/** Well-known service host names, matched exactly or as a parent domain (`my.openai.azure.com` -> `openai.azure.com`). */
export function techForHost(host: string): Tech | null {
  let h = host.trim().toLowerCase()
  if (!h || h.length > 253) return null
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '')
  h = h.replace(/[/?#].*$/, '')
  if (!h.startsWith('[')) h = h.replace(/:\d+$/, '')
  h = h.replace(/\.$/, '')
  if (!h || PRIVATE_HOST.test(h) || !h.includes('.') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) return null
  const map = get().hosts
  let rest = h
  for (let guard = 0; guard < 12 && rest; guard++) {
    const hit = map.get(rest)
    if (hit) return awsService(h, hit)
    const dot = rest.indexOf('.')
    if (dot < 0) break
    rest = rest.slice(dot + 1)
  }
  return null
}

// `*.amazonaws.com` is one parent domain; the service is in a label (`s3.eu-west-1`, `bucket.s3-eu-west-1`, `sqs.us-east-1`).
const AWS_SERVICES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|\.)s3(?:[.-]|$)/, 's3'],
  [/(?:^|\.)sqs(?:[.-]|$)/, 'sqs'],
  [/(?:^|\.)sns(?:[.-]|$)/, 'sns'],
  [/(?:^|\.)dynamodb(?:[.-]|$)/, 'dynamodb']
]

function awsService(host: string, fallback: Tech): Tech {
  if (fallback.key !== 'aws') return fallback
  for (const [re, key] of AWS_SERVICES) {
    if (re.test(host)) {
      const row = ROWS.find((r) => r.key === key)
      if (row) return { key: row.key, label: row.label, category: row.category }
    }
  }
  return fallback
}
