plugins {
    kotlin("jvm")
    kotlin("plugin.spring")
    `java-library`
    id("io.spring.dependency-management") version "1.1.7"
    id("org.jlleitschuh.gradle.ktlint") version "14.2.0"
    id("org.jooq.jooq-codegen-gradle") version "3.21.7"
}

group = "com.andrewtinyakov"
version = "0.1.0"
java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}
repositories {
    mavenCentral()
}

dependencyManagement {
    imports {
        mavenBom("org.springframework.boot:spring-boot-dependencies:4.1.1")
    }
}

dependencies {
    constraints {
        api("com.google.guava:guava:33.7.2-jre")
    }
    api("org.springframework.boot:spring-boot-starter-jooq")
    api("org.springframework.boot:spring-boot-starter-flyway")
    api("org.flywaydb:flyway-database-postgresql")
    api("tools.jackson.module:jackson-module-kotlin")
    api("com.github.f4b6a3:ulid-creator:5.2.4")
    api("org.postgresql:postgresql")
    runtimeOnly("com.yugabyte:jdbc-yugabytedb:42.7.3-yb-7")
    implementation("com.github.ben-manes.caffeine:caffeine")
    implementation("org.springframework:spring-web")
    compileOnly("jakarta.servlet:jakarta.servlet-api")
    implementation("io.micrometer:micrometer-core")
    compileOnly("org.springframework.boot:spring-boot-data-redis")
    implementation("io.lettuce:lettuce-core")
    implementation("org.springframework.data:spring-data-redis")
    jooqCodegen("org.postgresql:postgresql")
}

kotlin {
    compilerOptions {
        freeCompilerArgs.addAll("-Xjsr305=strict", "-Xannotation-default-target=param-property", "-Xwarning-level=DEPRECATION:error")
    }
}
kotlin.sourceSets.named("main") {
    kotlin.srcDir("src/generated/asyncapi/kotlin")
}
sourceSets.main {
    java.srcDir("src/generated/java")
}
ktlint {
    filter {
        exclude("**/generated/**")
    }
}

jooq {
    configuration {
        jdbc {
            driver = "org.postgresql.Driver"
            url = providers.environmentVariable("JOOQ_DB_URL").orElse("jdbc:postgresql://localhost:5432/messenger").get()
            user = providers.environmentVariable("JOOQ_DB_USER").orElse("messenger").get()
            password = providers.environmentVariable("JOOQ_DB_PASSWORD").orElse("messenger").get()
        }
        generator {
            name = "org.jooq.codegen.JavaGenerator"
            database {
                name = "org.jooq.meta.postgres.PostgresDatabase"
                inputSchema = "public"
                includes = ".*"
                excludes = "flyway_schema_history"
            }
            generate {
                isDaos = false
                isPojos = false
                isRecords = true
                isJavaTimeTypes = true
            }
            target {
                packageName = "com.andrewtinyakov.messenger.infrastructure.database.generated"
                directory = "${project.projectDir}/src/generated/java"
                encoding = "UTF-8"
                isClean = true
            }
        }
    }
}
